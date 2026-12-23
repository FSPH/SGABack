/**
 * Fluxo público da Captação: vitrine da agenda, disponibilidade, criação, confirmação por e-mail
 * (double opt-in) e cancelamento de agendamento. Regras de negócio aqui; persistência nos models; HTTP no controller.
 *
 * Invariantes:
 * - Inelegível (questionário ou faixa etária) => nada é persistido (minimização LGPD) e a regra que casou
 *   nunca é revelada (422 INELIGIBLE genérico).
 * - Double opt-in: o POST cria PENDENTE_CONFIRMACAO, que segura a vaga por CAPTACAO_CONFIRM_TTL_MINUTES
 *   (nunca além do início do horário). O token só sai no e-mail (não na resposta do POST): confirmar prova
 *   que quem agendou controla o endereço. O e-mail inicial leva SÓ o link; as instruções vão no e-mail
 *   CONFIRMATION, enfileirado ao confirmar. Sem como enfileirar o e-mail (SMTP desligado / links públicos
 *   não configurados / teto por destinatário ou por rede) o pedido é recusado sem gravar nada: não há vaga
 *   presa a um agendamento que nunca poderá ser confirmado.
 * - Pendente vencido libera a vaga: é marcado EXPIRADO com a agenda travada antes de contar vagas (e pela
 *   varredura de captacaoRetention, que também apaga os dados pessoais dele).
 * - Criação serializada por agenda (`SELECT ... FOR UPDATE`): vagas do bloco e do dia são conferidas
 *   com a agenda travada, então N+1 pedidos paralelos para N vagas geram exatamente N agendamentos.
 * - Mesma pessoa (personKey HMAC) só tem um agendamento ativo (AGENDADO ou pendente) por agenda/dia
 *   (checagem + índice parcial). Resposta UNIFORME: a tentativa duplicada recebe o mesmo 201 "verifique seu
 *   e-mail" de um pedido novo (sem criar registro e sem token), depois das mesmas checagens (vaga, teto por
 *   rede, orçamento de e-mail), para que ninguém descubra pelo CPF/e-mail se a pessoa já agendou naquele
 *   dia. O titular recebe um aviso (DUPLICATE_ATTEMPT) no e-mail do agendamento existente, dentro dos tetos.
 * - Teto persistente de agendamentos ativos por ipHash por agenda/dia (CAPTACAO_MAX_PER_IP_DAY), conferido
 *   com a agenda travada (o rate limit em memória não sobrevive a restart nem vale entre réplicas).
 * - Consentimento é GLOBAL (captacaoConsentGlobal). Global sem aviso de privacidade (ou sem os textos que a agenda
 *   exige: saúde se há questionário, responsável se aceita menores) => agenda nunca é oferecida (404, fail-closed).
 * - O agendamento guarda a versão global ("G-<n>") + o sha256 de cada texto aceito (aviso, saúde se há questionário,
 *   responsável se menor de 18), lidos da coluna notice_sha256 da versão (não recalculados do texto corrente),
 *   consent_source = GLOBAL e consent_global_version_id (linha PRIVACY).
 * - ORDEM DE LOCK na criação: head do consentimento global FOR SHARE -> agenda FOR UPDATE (mesma ordem do PUT
 *   global e da ativação de agenda; ver captacaoConsentGlobal). A comparação de versão e a gravação dos shas
 *   acontecem sob o head travado, então o PUT global nunca se intercala. A confirmação por token NUNCA
 *   reavalia a versão: o pendente guarda o que o titular viu e aceitou.
 * - Cancelamento apaga as respostas do questionário e o corpo dos e-mails com o link do token.
 * - POLÍTICA DE E-MAIL POR AGENDA (shared/captacaoDelivery.ts, decisão pura em resolveBooking): EMAIL_CONFIRM é o
 *   fluxo acima. NOTIFY_ONLY (e-mail REQUIRED/OPTIONAL) e OFF nascem AGENDADO (vaga definitiva, sem double opt-in):
 *   o e-mail CONFIRMATION, quando há endereço, é só aviso em melhor esforço (SMTP desligado / tetos estourados viram
 *   SKIPPED; NUNCA 503/429 por e-mail nesses modos). Sem a barreira do e-mail, o POST exige CAPTCHA
 *   (captacaoCaptcha) e devolve o `manageToken` UMA vez na resposta (o doador sem e-mail só tem esse token para
 *   consultar/cancelar). Duplicidade nesses modos é 409 ALREADY_BOOKED explícito (sem dados do agendamento
 *   existente): a resposta uniforme só vale no EMAIL_CONFIRM, onde o oráculo é fechado pelo e-mail. Pendentes já
 *   criados continuam válidos se o modo mudar (confirmar/cancelar olham o status da linha, não a política).
 * - CADASTRO DE DOADOR (captacaoDonor): `saveProfile` (opt-in) só vale com CAPTACAO_DONOR_KEY, CPF + e-mail e adulto.
 *   O agendamento carrega a intenção (save_profile + sha256 do aviso aceito); o cadastro é gravado SÓ na CONFIRMAÇÃO
 *   por link (e-mail verificado), em agenda EMAIL_CONFIRM; NOTIFY_ONLY/OFF nunca gravam (e-mail não verificado).
 *   A exclusão pelo titular (/excluir) só apaga o cadastro do par se o agendamento foi confirmado por e-mail verificado.
 * - O e-mail entra no outbox na mesma transação; falha de envio nunca desfaz o agendamento.
 *   O corpo é renderizado aqui porque o token só existe em claro na criação e na confirmação;
 *   a tentativa de envio imediata só é disparada depois do commit.
 */
import type { CaptacaoAgendamento } from "@prisma/client";
import { z } from "zod";
import { db } from "../../../platform/db/prisma.ts";
import { CaptacaoAgendaModel, dateKeyToDb, type AgendaWithSchedule, type Client } from "../infra/CaptacaoAgenda.ts";
import { CaptacaoAgendamentoModel } from "../infra/CaptacaoAgendamento.ts";
import { CaptacaoEmailOutboxModel } from "../infra/CaptacaoEmailOutbox.ts";
import { CaptacaoQuestionarioModel, type QuestionarioFull } from "../infra/CaptacaoQuestionario.ts";
import {
  LIMITS,
  PublicAvailabilityQuerySchema,
  RequiredFieldsSchema,
  ageOn,
  allowsMinors,
  buildPublicAppointmentSchema,
  canonicalEmail,
  agendaAgePolicy,
  effectiveAgeRange,
  effectiveRequiredFields,
  hasAgePolicy,
  isActiveBookingStatus,
  privacyNoticeError,
  consentTextErrors,
  type AgePolicy,
  type PublicAppointmentInput,
  type RequiredFields,
} from "../domain/captacao.ts";
import {
  agendaDeliveryPolicy,
  nextStepOf,
  requiresMailerUpfront,
  resolveBooking,
  type BookingResolution,
  type DeliveryPolicy,
} from "../domain/captacaoDelivery.ts";
import { CaptacaoCampanhaMetaModel } from "../infra/CaptacaoCampanhaMeta.ts";
import { askablePublicQuestions, loadPublicCampaignQuestions } from "./captacaoCampanhaMetas.ts";
import { validateCampaignAnswers, type PublicCampaignQuestions } from "../domain/captacaoMetas.ts";
import { campaignBlocksOffer, campaignBookingWindow, type CampaignGate, type PublicCampaign } from "../domain/captacaoCampanha.ts";
import { isClosedAudience, type PublicAgendaListItem } from "../domain/captacaoConvite.ts";
import { CaptacaoCampanhaModel } from "../infra/CaptacaoCampanha.ts";
import { audit } from "./captacaoAudit.ts";
import { getCachedAvailability, invalidateAvailability, setCachedAvailability } from "./captacaoAvailabilityCache.ts";
import { captacaoSetting, donorProfileEnabled, publicLinksProblem } from "./captacaoConfig.ts";
import { CaptacaoPaginaModel } from "../infra/CaptacaoPaginaAgendamento.ts";
import { eraseProfileOfAppointment, profileEligible, saveProfileFromAppointment } from "./captacaoDonor.ts";
import { CaptacaoGlobalConsentModel } from "../infra/CaptacaoGlobalConsent.ts";
import {
  freshGlobalConsent,
  publicGlobalConsent,
  resolveGlobalConsent,
  type GlobalConsent,
} from "./captacaoConsentGlobal.ts";
import { IP_CAP, enqueueCaptacaoEmail, reserveEmailBudget } from "./captacaoEmailQueue.ts";
import { checkEligibility, type ValidatedAnswer } from "./captacaoEligibility.ts";
import { CaptacaoError, notFound, parseOrThrow, prismaCode, validationError } from "./captacaoErrors.ts";
import {
  addDays,
  checkSlot,
  computeAvailability,
  toDateKey,
  toLocal,
  type AvailabilityInput,
  type SlotBooking,
} from "./captacaoSlots.ts";
import { generateToken, hashToken, inviteTokenValid, isWellFormedToken, requireCaptacaoHasher, type CaptacaoHasher } from "../infra/captacaoToken.ts";
import { marcarLinkConvocacaoUsado } from "../infra/hemovida/convocacaoLink.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";
import {
  buildManageUrl,
  renderCancellation,
  renderConfirmation,
  renderConfirmationRequest,
  renderDuplicateAttempt,
} from "../infra/emailTemplates.ts";
import { anonymizeInTx } from "../infra/captacaoRetention.ts";
import { notifyEmailQueued } from "../infra/emailWorker.ts";
import { isMailerEnabled } from "../../../platform/mail/mailer.ts";
import { chamada } from "../../chamada/public/index.ts";

const SLUG_PARAM_RE = /^[a-z0-9-]{1,80}$/;
const AGENDA_NOT_FOUND = "Agenda não encontrada";
const APPOINTMENT_NOT_FOUND = "Agendamento não encontrado";
const MINUTE_MS = 60_000;
const DEFAULT_TIMEZONE = "America/Sao_Paulo";

const SLOT_FULL = () => new CaptacaoError(409, "SLOT_FULL", "Este horário acabou de esgotar; escolha outro");
const AGENDA_CHANGED = () => new CaptacaoError(409, "AGENDA_CHANGED", "A agenda foi atualizada; recarregue a página");
const IP_DAILY_LIMIT = () =>
  new CaptacaoError(429, "IP_DAILY_LIMIT", "Limite de agendamentos a partir desta rede atingido para este dia");
/** `currentVersion` (pública) deixa o front recarregar o aviso novo sem adivinhar. */
const CONSENT_OUTDATED = (currentVersion: string | null) =>
  new CaptacaoError(
    409,
    "CONSENT_OUTDATED",
    "O aviso de privacidade foi atualizado; recarregue a página",
    { consentVersion: "Versão do aviso desatualizada" },
    { currentVersion },
  );
const INELIGIBLE = () =>
  new CaptacaoError(
    422,
    "INELIGIBLE",
    "Com base nas respostas, não é possível agendar neste momento. Procure a unidade para orientação.",
  );
const GUARDIAN_REQUIRED = () =>
  validationError({ guardianConsent: "Menor de 18 anos: é necessária a autorização do responsável legal" });
/** Sem dados do agendamento existente. */
const ALREADY_BOOKED = () => new CaptacaoError(409, "ALREADY_BOOKED", "Já existe um agendamento seu para este dia");
const MAILER_UNAVAILABLE = () =>
  new CaptacaoError(503, "MAILER_DISABLED", "Não é possível agendar agora: envio de e-mail indisponível");
const EMAIL_RECIPIENT_LIMIT = () =>
  new CaptacaoError(429, "EMAIL_RECIPIENT_LIMIT", "Limite de e-mails para este endereço atingido hoje; tente amanhã");
const EMAIL_IP_LIMIT = () =>
  new CaptacaoError(429, "EMAIL_IP_LIMIT", "Muitos pedidos de agendamento a partir desta rede; tente novamente mais tarde");
const PUBLIC_LINKS_UNAVAILABLE = () =>
  new CaptacaoError(503, "SERVICE_UNAVAILABLE", "Agendamento indisponível no momento");
const CONFIRMATION_EXPIRED = () =>
  new CaptacaoError(410, "CONFIRMATION_EXPIRED", "O prazo para confirmar terminou e o horário foi liberado; agende novamente");
const NOT_CONFIRMABLE = () => new CaptacaoError(409, "NOT_CONFIRMABLE", "Este agendamento não pode ser confirmado");

// ─── Helpers de agregado ────────────────────────────────────────────────────

type AgeFields = { minAge?: number | null; maxAge?: number | null; acceptsMinors?: boolean | null };

/** Campos do doador efetivos (com política de idade, data de nascimento sempre REQUIRED). */
export function agendaRequiredFields(agenda: { requiredFields: unknown } & AgeFields): RequiredFields {
  const parsed = RequiredFieldsSchema.safeParse(agenda.requiredFields ?? {});
  return effectiveRequiredFields(parsed.success ? parsed.data : {}, agendaAgePolicy(agenda));
}

/** Entrada do cálculo de slots a partir da agenda (com regras e bloqueios) e dos agendamentos ativos. */
export function scheduleInput(agenda: AgendaWithSchedule, bookings: SlotBooking[], now: Date): AvailabilityInput {
  return {
    config: {
      timezone: agenda.timezone,
      slotCapacity: agenda.slotCapacity,
      dailyCapacity: agenda.dailyCapacity,
      minAdvanceMinutes: agenda.minAdvanceMinutes,
      maxAdvanceDays: agenda.maxAdvanceDays,
      // Agenda de campanha: o período e o status da campanha limitam as vagas (disponibilidade pública, preview e POST).
      campaignWindow: campaignBookingWindow(agenda.campanha),
    },
    rules: agenda.regras,
    blocks: agenda.bloqueios,
    bookings,
    now,
  };
}

type HoldingRow = Pick<CaptacaoAgendamento, "status" | "slotStart"> & { confirmExpiresAt?: Date | null };

/** Pendente cujo prazo de confirmação já venceu (ainda não varrido). */
const pendingExpired = (row: HoldingRow, now: Date) =>
  row.status === "PENDENTE_CONFIRMACAO" && (!row.confirmExpiresAt || row.confirmExpiresAt.getTime() <= now.getTime());

/** Status visto de fora: pendente vencido já é EXPIRADO, mesmo antes da varredura. */
export function effectiveStatus(row: HoldingRow, now: Date): string {
  return pendingExpired(row, now) ? "EXPIRADO" : row.status;
}

/** Ocupa vaga agora (AGENDADO ou pendente no prazo). */
export function holdsSlot(row: HoldingRow, now: Date): boolean {
  const status = effectiveStatus(row, now);
  return status === "AGENDADO" || status === "PENDENTE_CONFIRMACAO";
}

/**
 * O cadastro de doador só existe com e-mail VERIFICADO: chave válida, confirmação por link (EMAIL_CONFIRM), e-mail
 * pedido e CPF pedido (a chave do cadastro é o par CPF + e-mail). Fonte única da vitrine e da validação do POST.
 */
export function donorProfileOffered(
  agenda: { requiredFields: unknown; donorEmailMode?: unknown; confirmationMode?: unknown } & AgeFields,
): boolean {
  const delivery = agendaDeliveryPolicy(agenda);
  return (
    donorProfileEnabled() &&
    delivery.confirmationMode === "EMAIL_CONFIRM" &&
    delivery.donorEmailMode !== "OFF" &&
    Boolean(agendaRequiredFields(agenda).cpf)
  );
}

/** Campos da agenda que decidem se ela pode ser oferecida ao público (os textos vêm do consentimento global). */
export type OfferFields = {
  id: number;
  status: string;
  publishedQuestionnaireId: number | null;
  /** Fuso da agenda: a data local do período da campanha é calculada nele (ausente = America/Sao_Paulo). */
  timezone?: string;
  /** Campanha de origem (null/ausente = agenda avulsa, sem restrição). */
  campanha?: (CampaignGate & { id?: number; audienceKind?: string | null; inviteTokenHash?: string | null; inviteRotatedAt?: Date | null }) | null;
} & AgeFields;

type OfferConsent = Pick<GlobalConsent, "privacyNotice" | "healthConsentText" | "guardianConsentText">;

/**
 * Por que a agenda NÃO pode ser oferecida ao público (vazio = pode): precisa estar ACTIVE e o consentimento
 * GLOBAL precisa ter o aviso de privacidade (mínimo LIMITS.privacyNoticeMin) e os textos que a agenda exige
 * (saúde se há questionário, responsável se aceita menores). Agenda de CAMPANHA também exige a campanha ACTIVE e a data
 * de hoje (fuso da agenda) dentro de [startsOn, endsOn] E o instante dentro da janela de inscrição bookingOpensAt/ClosesAt
 * ("campaign"; ENDED é derivado do fim do período). Fonte única da
 * vitrine, da listagem e da criação.
 */
export function offerProblems(agenda: OfferFields, consent: OfferConsent, now: Date = new Date()): string[] {
  if (agenda.status !== "ACTIVE") return ["status"];
  if (campaignBlocksOffer(agenda.campanha, toLocal(now, agenda.timezone ?? DEFAULT_TIMEZONE).date, now)) return ["campaign"];
  if (privacyNoticeError("ACTIVE", consent.privacyNotice)) return ["privacyNotice"];
  return Object.keys(
    consentTextErrors({
      status: agenda.status,
      publishedQuestionnaireId: agenda.publishedQuestionnaireId,
      healthConsentText: consent.healthConsentText,
      guardianConsentText: consent.guardianConsentText,
      ...agendaAgePolicy(agenda),
    }),
  );
}

/** offerProblems com aviso no log (agenda ACTIVE incompleta é dado inconsistente que o admin precisa ver). */
function isOffered(agenda: OfferFields, consent: OfferConsent, now: Date = new Date()): boolean {
  const problems = offerProblems(agenda, consent, now);
  // Campanha fora do ar/período é estado normal (não inconsistência): sem aviso no log.
  if (problems.length && agenda.status === "ACTIVE" && !problems.includes("campaign")) {
    console.warn(`[captacao] agenda id=${agenda.id} ACTIVE sem consentimento global (${problems.join(", ")}): fora do ar no público`);
  }
  return problems.length === 0;
}

/**
 * Agenda de campanha FECHADA (FECHADO_PARCEIRO) só é alcançável com o token de convite vigente da campanha; as demais não
 * pedem nada. É a ÚNICA porta de acesso por slug (página, disponibilidade e POST), então a vitrine e o booking não divergem.
 * O token esperado é RECALCULADO com o pepper atual (inviteTokenValid), não lido do banco: trocar o pepper invalida os convites.
 * `hasher` injetável (testes); padrão = o do ambiente (só é exigido quando a campanha é fechada).
 */
export function hasInviteAccess(agenda: Pick<OfferFields, "campanha">, inviteToken: unknown, hasher?: CaptacaoHasher): boolean {
  const campanha = agenda.campanha;
  if (!isClosedAudience(campanha)) return true;
  return inviteTokenValid(hasher ?? requireCaptacaoHasher(), inviteToken, {
    id: campanha?.id ?? 0,
    inviteRotatedAt: campanha?.inviteRotatedAt ?? null,
    inviteTokenHash: campanha?.inviteTokenHash ?? null,
  });
}

/**
 * Agenda ACTIVE e oferecida (consentimento global completo) pelo slug; qualquer outra coisa (inexistente,
 * rascunho, inativa, global vazio, slug lixo, campanha fechada sem o convite vigente) => 404 (o mesmo para todos).
 * `consent` omitido = global em cache curto (GETs públicos); o POST passa o global lido SEM cache (loadFreshConsent).
 */
export async function loadActiveAgenda(slug: string, consent?: GlobalConsent, inviteToken?: string | null): Promise<AgendaWithSchedule> {
  if (!SLUG_PARAM_RE.test(slug)) throw notFound(AGENDA_NOT_FOUND);
  const agenda = await CaptacaoAgendaModel.findBySlug(slug);
  if (!agenda || !hasInviteAccess(agenda, inviteToken) || !isOffered(agenda, consent ?? (await publicGlobalConsent()))) {
    throw notFound(AGENDA_NOT_FOUND);
  }
  return agenda;
}

/** Global lido do banco, sem cache: entrada do POST de agendamento. */
export const loadFreshConsent = freshGlobalConsent;

async function publishedQuestionnaire(agenda: { publishedQuestionnaireId: number | null }) {
  return agenda.publishedQuestionnaireId ? CaptacaoQuestionarioModel.findById(agenda.publishedQuestionnaireId) : null;
}

// ─── Vitrine (whitelist explícita: regras de inelegibilidade NUNCA saem daqui) ─

/**
 * Menor intervalo de bloco entre as regras da agenda (o intervalo vive só nas regras). Agenda sem regras
 * não gera horário algum: devolve null (o front trata como "sem horários").
 */
export function smallestSlotInterval(regras: { slotIntervalMinutes: number }[]): number | null {
  return regras.length ? Math.min(...regras.map((r) => r.slotIntervalMinutes)) : null;
}

/** Única parte da campanha que sai no público. */
export function toPublicCampaign(campaign: { name: string; publicText: string | null; startsOn: Date | string; endsOn: Date | string } | null | undefined): PublicCampaign | null {
  if (!campaign) return null;
  return { name: campaign.name, publicText: campaign.publicText ?? null, startsOn: toDateKey(campaign.startsOn), endsOn: toDateKey(campaign.endsOn) };
}

export function toPublicAgenda(
  agenda: AgendaWithSchedule,
  questionnaire: QuestionarioFull | null,
  consent: GlobalConsent,
  rawCampaignQuestions: PublicCampaignQuestions | null = null,
) {
  // Fail-closed: pergunta de campanha só é servida com o texto de saúde vigente (coleta dado de saúde).
  const campaignQuestions = askablePublicQuestions(rawCampaignQuestions, consent);
  const policy = agendaAgePolicy(agenda);
  const range = hasAgePolicy(policy) ? effectiveAgeRange(policy) : null;
  const minors = hasAgePolicy(policy) && allowsMinors(policy);
  const delivery = agendaDeliveryPolicy(agenda);
  return {
    slug: agenda.slug,
    name: agenda.name,
    description: agenda.description,
    timezone: agenda.timezone,
    instructions: agenda.instructions,
    /** Campanha de origem (whitelist: nome, texto de divulgação e período; nada de meta, coordenação, orçamento ou notas). */
    campaign: toPublicCampaign(agenda.campanha),
    privacyNotice: consent.privacyNotice,
    consentVersion: consent.version,
    /** Derivado: o menor intervalo entre as regras (null = agenda sem regras/horários). */
    slotIntervalMinutes: smallestSlotInterval(agenda.regras),
    minAdvanceMinutes: agenda.minAdvanceMinutes,
    maxAdvanceDays: agenda.maxAdvanceDays,
    /** Prazo (minutos) para o doador confirmar pelo e-mail; null fora de EMAIL_CONFIRM. */
    confirmTtlMinutes: requiresMailerUpfront(delivery) ? captacaoSetting("confirmTtlMinutes") : null,
    /** `email` = modo da agenda (REQUIRED | OPTIONAL | OFF; OFF = não enviar o campo). */
    fields: { name: "REQUIRED", email: delivery.donorEmailMode, ...agendaRequiredFields(agenda) },
    /** EMAIL_CONFIRM (double opt-in) | NOTIFY_ONLY (agendado direto; a resposta do POST traz `manageToken`). */
    confirmation: delivery.confirmationMode,
    /** O POST exige `captchaToken` (Turnstile) nos modos sem confirmação por e-mail. */
    requiresCaptcha: resolveBooking(delivery).requiresCaptcha,
    /** Faixa etária efetiva (anos completos no dia do horário); null = sem limite. */
    minAge: range?.min ?? null,
    maxAge: range?.max ?? null,
    /** Menor de 18 pode agendar com `guardianConsent: true` (texto em guardianConsentText). */
    acceptsMinors: minors,
    guardianConsentText: minors ? consent.guardianConsentText : null,
    /**
     * Cadastro de doador reutilizável disponível: CAPTACAO_DONOR_KEY válida E agenda EMAIL_CONFIRM (e-mail verificado)
     * que pede CPF e e-mail. O POST só aceita `saveProfile` quando true.
     */
    donorProfileEnabled: donorProfileOffered(agenda),
    /**
     * Há questionário OU pergunta de campanha (metas/situações, dado de saúde: tipo sanguíneo, situação): o POST exige
     * `healthConsent: true` (texto em healthConsentText). O front mostra o texto e, nas perguntas de campanha, "Prefiro não informar".
     */
    requiresHealthConsent: questionnaire != null || campaignQuestions != null,
    healthConsentText: questionnaire != null || campaignQuestions != null ? consent.healthConsentText : null,
    /**
     * Perguntas de meta/situação da campanha (whitelist: texto, tipo, obrigatoriedade e opções; NUNCA alvo numérico nem
     * prioritária). O POST responde em `campaignAnswers: { metas: { [id]: opcaoId }, situacoes: { [id]: boolean } }`.
     */
    campaignQuestions,
    questionario: questionnaire
      ? {
          version: questionnaire.version,
          title: questionnaire.title,
          perguntas: questionnaire.perguntas.map((p) => ({
            key: p.key,
            text: p.text,
            helpText: p.helpText,
            type: p.type,
            required: p.required,
            opcoes: p.opcoes.map((o) => ({ value: o.value, label: o.label })),
          })),
        }
      : null,
  };
}

export async function getPublicAgenda(slug: string, inviteToken?: string | null) {
  const consent = await publicGlobalConsent();
  const agenda = await loadActiveAgenda(slug, consent, inviteToken);
  const [questionnaire, campaignQuestions] = await Promise.all([publishedQuestionnaire(agenda), loadPublicCampaignQuestions(agenda.campanhaId)]);
  return toPublicAgenda(agenda, questionnaire, consent, campaignQuestions);
}

const positiveIntParam = z
  .string()
  .regex(/^[1-9]\d{0,9}$/, "Informe um inteiro positivo")
  .transform(Number)
  .refine((n) => n <= 2_147_483_647, "Valor fora do intervalo");

export const PUBLIC_AGENDAS_DEFAULT_LIMIT = 20;
export const PUBLIC_AGENDAS_MAX_LIMIT = 50;
/** Cursor = base64url(JSON [nome<=200, id]); 2048 cobre nome de 200 chars multibyte/com escapes JSON. */
export const PUBLIC_AGENDAS_CURSOR_MAX = 2048;

/** Query de GET /agendas: strict (parâmetro desconhecido => 400); `limit` 1..50 (padrão 20); `cursor` opaco. */
export const PublicAgendaListQuerySchema = z
  .object({
    serviceId: positiveIntParam.optional(),
    unitId: positiveIntParam.optional(),
    limit: z
      .string()
      .regex(/^\d{1,3}$/, "Informe um inteiro entre 1 e 50")
      .transform(Number)
      .refine((n) => n >= 1 && n <= PUBLIC_AGENDAS_MAX_LIMIT, "Informe um inteiro entre 1 e 50")
      .default(String(PUBLIC_AGENDAS_DEFAULT_LIMIT)),
    cursor: z.string().min(1).max(PUBLIC_AGENDAS_CURSOR_MAX).optional(),
  })
  .strict();

type AgendaCursor = { name: string; id: number };

const encodeCursor = (c: AgendaCursor) => Buffer.from(JSON.stringify([c.name, c.id]), "utf8").toString("base64url");

/** Cursor opaco = (nome, id) do último item da página anterior; qualquer coisa fora disso => 400. */
function decodeCursor(raw: string): AgendaCursor {
  const invalid = () => validationError({ cursor: "Cursor inválido" });
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw invalid();
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (Array.isArray(parsed) && parsed.length === 2) {
      const [name, id] = parsed;
      if (typeof name === "string" && name.length <= 200 && Number.isInteger(id) && id > 0) return { name, id };
    }
  } catch {
    /* cai no erro abaixo */
  }
  throw invalid();
}

const nameCollator = new Intl.Collator("pt-BR");
/** Ordem estável da vitrine: nome, depois id. */
const compareAgendas = (a: AgendaCursor, b: AgendaCursor) => nameCollator.compare(a.name, b.name) || a.id - b.id;

/**
 * Agendas ACTIVE e oferecidas (mesma regra da página da agenda e da criação; sem aviso no log a cada listagem). A vitrine
 * pública NUNCA lista agenda de campanha fechada (só o convite as revela: `offeredAgendasOfCampaign`).
 */
async function offeredAgendas(filter: { unitId?: number; serviceId?: number } = {}) {
  const consent = await publicGlobalConsent();
  // Página fora do ar: a vitrine fica vazia. "Serviços exibidos": só os escolhidos aparecem na vitrine.
  const page = await CaptacaoPaginaModel.get();
  if (!page.published) return [];
  const candidates = await CaptacaoAgendaModel.listActive(filter);
  return candidates
    .filter((a) => !isClosedAudience(a.campanha) && offerProblems(a, consent).length === 0)
    .filter((a) => page.servicesMode === "all" || page.serviceIds.includes(a.serviceId))
    .sort(compareAgendas);
}

/** Agendas oferecidas de UMA campanha (a página do convite); a autorização do convite é de quem chama. */
export async function offeredAgendasOfCampaign(campanhaId: number, now: Date = new Date()) {
  const consent = await publicGlobalConsent();
  const candidates = await CaptacaoAgendaModel.listActive({ campanhaId });
  return candidates.filter((a) => offerProblems(a, consent, now).length === 0).sort(compareAgendas);
}

/** Categoria pública: o tipo de ação da campanha, ou "Atendimento regular" para a agenda permanente. */
export function publicCategory(campanha: { tipoAcao?: { nome: string; descricao: string | null } | null } | null | undefined): PublicAgendaListItem["category"] {
  if (campanha) return { name: campanha.tipoAcao?.nome ?? "Campanha", description: campanha.tipoAcao?.descricao ?? null, campaign: true };
  return { name: "Atendimento regular", description: "Agendas permanentes das unidades, o ano todo.", campaign: false };
}

/** Slots disponíveis nos próximos VITRINE_DAYS dias para cada agenda (1 query de agendas + 1 de agendamentos). */
const VITRINE_DAYS = 14;
async function vitrineSlotsFor(agendas: { id: number; timezone: string | null }[], now: Date): Promise<Map<number, { available: number; total: number }>> {
  if (agendas.length === 0) return new Map();
  const ids = agendas.map((a) => a.id);
  const full = await db().captacaoAgenda.findMany({ where: { id: { in: ids } }, include: { regras: { orderBy: [{ kind: "asc" }, { weekday: "asc" }, { date: "asc" }, { startTime: "asc" }] }, bloqueios: { orderBy: [{ date: "asc" }, { startTime: "asc" }] }, campanha: { select: { id: true, audienceKind: true, inviteTokenHash: true, inviteRotatedAt: true, name: true, publicText: true, status: true, startsOn: true, endsOn: true, bookingOpensAt: true, bookingClosesAt: true, tipoAcao: { select: { nome: true, descricao: true } } } } } });
  const byId = new Map(full.map((a) => [a.id, a]));
  // Compute common date range using each agenda's timezone
  const bookings = await CaptacaoAgendamentoModel.activeInRangeBatch(ids, toDateKey(now), addDays(toDateKey(now), VITRINE_DAYS), now);
  const bookingsByAgenda = new Map<number, typeof bookings>();
  for (const b of bookings) {
    if (!bookingsByAgenda.has(b.agendaId)) bookingsByAgenda.set(b.agendaId, []);
    bookingsByAgenda.get(b.agendaId)!.push(b);
  }
  const result = new Map<number, { available: number; total: number }>();
  for (const a of agendas) {
    const full2 = byId.get(a.id);
    if (!full2) continue;
    const tz = a.timezone ?? DEFAULT_TIMEZONE;
    const today = toLocal(now, tz).date;
    const to = addDays(today, VITRINE_DAYS);
    const days = computeAvailability(scheduleInput(full2, bookingsByAgenda.get(a.id) ?? [], now), today, to);
    let available = 0, total = 0;
    for (const d of days) for (const s of d.slots) { total += s.capacity; available += s.remaining; }
    result.set(a.id, { available, total });
  }
  return result;
}

/** Item da vitrine (whitelist: slug, nome, descrição e {id,name} de unidade/serviço; ausentes => null). */
export async function toPublicAgendaListItems(
  agendas: { id: number; slug: string; name: string; description: string | null; unitId: number; serviceId: number; timezone: string | null; campanha?: { tipoAcao?: { nome: string; descricao: string | null } | null } | null }[],
): Promise<PublicAgendaListItem[]> {
  const names = await chamada.namesOf(
    [...new Set(agendas.map((a) => a.unitId))],
    [...new Set(agendas.map((a) => a.serviceId))],
  );
  const slots = await vitrineSlotsFor(agendas.map((a) => ({ id: a.id, timezone: a.timezone })), new Date());
  return agendas.map((a) => ({
    slug: a.slug,
    name: a.name,
    description: a.description,
    category: publicCategory(a.campanha),
    unit: names.units.has(a.unitId) ? { id: a.unitId, name: names.units.get(a.unitId)! } : null,
    service: names.services.has(a.serviceId) ? { id: a.serviceId, name: names.services.get(a.serviceId)! } : null,
    availableSlots: slots.get(a.id) ?? null,
  }));
}

/**
 * Vitrine paginada. Só `slug`, `name`, `description` e `{id,name}` de unidade/serviço saem daqui (whitelist
 * explícita: nada de ids de agenda, capacidade ou regras). Unidade/serviço ausentes => null.
 */
export async function listPublicAgendas(query: unknown = {}) {
  const { serviceId, unitId, limit, cursor } = parseOrThrow(PublicAgendaListQuerySchema, query);
  const after = cursor ? decodeCursor(cursor) : null;
  const offered = await offeredAgendas({ unitId, serviceId });
  const rest = after ? offered.filter((a) => compareAgendas(a, after) > 0) : offered;
  const page = rest.slice(0, limit);
  const last = page[page.length - 1];
  return {
    agendas: await toPublicAgendaListItems(page),
    nextCursor: rest.length > page.length && last ? encodeCursor(last) : null,
  };
}

/** Filtros da vitrine: só serviços/unidades com ao menos uma agenda ativa e oferecida, ordenados por nome e id. */
export async function listPublicFilters() {
  const offered = await offeredAgendas();
  const names = await chamada.namesOf(
    [...new Set(offered.map((a) => a.unitId))],
    [...new Set(offered.map((a) => a.serviceId))],
  );
  const toSorted = (m: Map<number, string>) =>
    [...m.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => compareAgendas(a, b));
  const serviceCount = new Map<number, number>();
  for (const a of offered) serviceCount.set(a.serviceId, (serviceCount.get(a.serviceId) ?? 0) + 1);
  return {
    services: toSorted(names.services).map((s) => ({ ...s, agendaCount: serviceCount.get(s.id) ?? 0 })),
    units: toSorted(names.units),
  };
}

type PublicAvailability = {
  timezone: string;
  from: string;
  to: string;
  days: { date: string; slots: { start: string; end: string; time: string; remaining: number; capacity: number }[] }[];
};

/** Valor em cache: a resposta + o necessário para reavaliar o gate da campanha sem ir ao banco. */
type CachedAvailability = { campanha: OfferFields["campanha"]; timezone: string; availability: PublicAvailability };

/**
 * Disponibilidade pública: só horário e vagas restantes (sem contagem de ocupação). Pendentes no prazo ocupam
 * vaga. Intervalo de até LIMITS.publicAvailabilityRangeDays dias; resposta em cache curto por agenda+intervalo
 * (captacaoAvailabilityCache), invalidado nas mudanças de agenda e de agendamento.
 */
export async function getPublicAvailability(slug: string, query: unknown, now: Date, inviteToken?: string | null): Promise<PublicAvailability> {
  const { from, to } = parseOrThrow(PublicAvailabilityQuerySchema, query);
  const cached = getCachedAvailability<CachedAvailability>(slug, from, to);
  // O gate da campanha (data de hoje no fuso da agenda x período, e o instante x janela de inscrição) é reavaliado a cada leitura: o cache nunca serve
  // horários de campanha fora do período. Bloqueado => segue o caminho autoritativo (loadActiveAgenda), que decide/404.
  if (cached && !isClosedAudience(cached.campanha) && !campaignBlocksOffer(cached.campanha, toLocal(now, cached.timezone).date, now)) return cached.availability;
  const agenda = await loadActiveAgenda(slug, undefined, inviteToken);
  const bookings = await CaptacaoAgendamentoModel.activeInRange(agenda.id, from, to, now);
  const days = computeAvailability(scheduleInput(agenda, bookings, now), from, to);
  const result: PublicAvailability = {
    timezone: agenda.timezone,
    from,
    to,
    days: days.map((d) => ({
      date: d.date,
      slots: d.slots.map((s) => ({ start: s.start, end: s.end, time: s.time, remaining: s.remaining, capacity: s.capacity })),
    })),
  };
  const entry: CachedAvailability = { campanha: agenda.campanha ?? null, timezone: agenda.timezone ?? DEFAULT_TIMEZONE, availability: result };
  // Agenda de campanha fechada nunca entra no cache (a chave é só o slug: um acesso com convite serviria quem não tem).
  if (!isClosedAudience(agenda.campanha)) setCachedAvailability(slug, from, to, agenda.id, entry);
  return result;
}

// ─── Criação ────────────────────────────────────────────────────────────────

/** Nomes do campo-isca. `contact_ref` é o atual; `website` é o legado, aceito por compatibilidade (remover numa versão futura). */
export const HONEYPOT_FIELDS = ["contact_ref", "website"] as const;

/** Honeypot: campos invisíveis; humano deixa vazios. */
export function isHoneypotTriggered(body: unknown): boolean {
  const obj = (body ?? {}) as Record<string, unknown>;
  return HONEYPOT_FIELDS.some((f) => obj[f] !== undefined && obj[f] !== null && String(obj[f]).trim() !== "");
}

type PublicAgendaRef = { slug: string; name: string; timezone: string; instructions: string | null };

type PublicRow = Pick<CaptacaoAgendamento, "status" | "slotStart" | "slotDate"> & { confirmExpiresAt?: Date | null };

function toPublicAppointment(row: PublicRow, agenda: PublicAgendaRef, now: Date) {
  const status = effectiveStatus(row, now);
  const pending = status === "PENDENTE_CONFIRMACAO";
  return {
    status,
    slotStart: row.slotStart.toISOString(),
    slotDate: toDateKey(row.slotDate),
    /** Prazo para confirmar pelo link do e-mail (só em PENDENTE_CONFIRMACAO). */
    confirmExpiresAt: pending && row.confirmExpiresAt ? row.confirmExpiresAt.toISOString() : null,
    confirmable: pending,
    cancelable: (status === "AGENDADO" || pending) && row.slotStart.getTime() > now.getTime(),
    agenda: { slug: agenda.slug, name: agenda.name, timezone: agenda.timezone, instructions: agenda.instructions },
  };
}

/** Prazo de confirmação: TTL configurado, nunca depois do início do horário. */
export function confirmDeadline(slotStart: Date, now: Date): Date {
  const ttl = new Date(now.getTime() + captacaoSetting("confirmTtlMinutes") * MINUTE_MS);
  return ttl.getTime() < slotStart.getTime() ? ttl : slotStart;
}

export type EmailStatus = "PENDING" | "SKIPPED" | "NONE";

/**
 * Resposta de sucesso do POST, montada só com o que o cliente enviou + agenda + relógio (+ token e e-mail quando
 * o agendamento foi gravado). EMAIL_CONFIRM: pendente, sem token ("verifique seu e-mail"), a MESMA para pedido
 * novo, tentativa duplicada e honeypot. Modos sem confirmação: AGENDADO + `manageToken` (uma vez) e `nextStep`
 * CHECK_EMAIL (há e-mail de aviso) | BOOKED. `emailStatus`: PENDING (na fila) | SKIPPED (não saiu: SMTP/teto) |
 * NONE (sem e-mail).
 */
export function bookingResponse(
  agenda: PublicAgendaRef,
  slotStart: Date,
  now: Date,
  resolution: BookingResolution,
  extra: { manageToken?: string; emailStatus?: EmailStatus } = {},
) {
  const slotDate = dateKeyToDb(toLocal(slotStart, agenda.timezone).date);
  const confirmExpiresAt = resolution.status === "PENDENTE_CONFIRMACAO" ? confirmDeadline(slotStart, now) : null;
  const emailStatus: EmailStatus = extra.emailStatus ?? (resolution.firstEmail ? "PENDING" : "NONE");
  return {
    appointment: toPublicAppointment({ status: resolution.status, slotStart, slotDate, confirmExpiresAt }, agenda, now),
    emailStatus,
    nextStep: nextStepOf(resolution),
    ...(resolution.exposesManageToken && extra.manageToken ? { manageToken: extra.manageToken } : {}),
  };
}

/** Resposta do honeypot: mesmo formato do sucesso do modo da agenda (token aleatório descartável), nada gravado. */
export function fakeAppointmentResponse(agenda: AgendaWithSchedule, body: unknown, now: Date) {
  const raw = (body as { slotStart?: unknown } | null)?.slotStart;
  const slotStart = typeof raw === "string" && !Number.isNaN(Date.parse(raw)) ? new Date(raw) : now;
  const email = (body as { donor?: { email?: unknown } } | null)?.donor?.email;
  const resolution = resolveBooking(agendaDeliveryPolicy(agenda), typeof email === "string" ? email : null);
  // Sem confirmação o aviso é melhor esforço: com SMTP desligado o modo real devolve SKIPPED, não PENDING.
  const emailStatus: EmailStatus | undefined =
    resolution.firstEmail && resolution.status === "AGENDADO" && !isMailerEnabled() ? "SKIPPED" : undefined;
  return bookingResponse(agenda, slotStart, now, resolution, { manageToken: generateToken(), emailStatus });
}

/**
 * Links dos e-mails configurados (CAPTACAO_PUBLIC_BASE_URL / CONFIRM_URL). Sem eles um pedido EMAIL_CONFIRM nunca
 * poderia ser confirmado: 503 genérico antes de ler o corpo (detalhe só no log, sem valores). Agenda sem
 * confirmação por e-mail não exige: o aviso, se não der para montar, vira SKIPPED.
 */
export function assertPublicLinksConfigured(policy: DeliveryPolicy, env: NodeJS.ProcessEnv = process.env): void {
  if (!requiresMailerUpfront(policy)) return;
  const problem = publicLinksProblem(env);
  if (!problem) return;
  console.error(`[captacao] ${problem}: agendamento público indisponível`);
  throw PUBLIC_LINKS_UNAVAILABLE();
}

const HEALTH_CONSENT_REQUIRED = "É necessário consentir com o uso dos dados de saúde";

export type ParsedAppointment = {
  input: PublicAppointmentInput;
  personKey: string;
  slotStart: Date;
  /** Política de e-mail da agenda no momento da validação (reconferida sob o lock). */
  policy: DeliveryPolicy;
  /** O que o pedido fará nessa política (status inicial, e-mail, CAPTCHA, token). */
  resolution: BookingResolution;
};

export type PreparedAppointment = ParsedAppointment & {
  answers: ValidatedAnswer[];
  questionarioId: number | null;
  /** Textos dos alertas de triagem (regras com ação ALERT que casaram); vazio = nenhum. Só a equipe vê. */
  triageAlerts: string[];
  /** Doador menor de 18 em agenda que aceita menores: grava a autorização do responsável. */
  guardianConsent: boolean;
};

/**
 * Valida o corpo (campos que a agenda pede; `healthConsent` se há questionário) e a versão do consentimento
 * contra o global informado; calcula a personKey. Sem I/O.
 */
export function parseAppointmentRequest(
  agenda: AgendaWithSchedule,
  body: unknown,
  hasher: CaptacaoHasher,
  consent: Pick<GlobalConsent, "version">,
): ParsedAppointment {
  const policy = agendaDeliveryPolicy(agenda);
  const schema = buildPublicAppointmentSchema(agendaRequiredFields(agenda), {
    requiresHealthConsent: agenda.publishedQuestionnaireId != null,
    donorEmailMode: policy.donorEmailMode,
  });
  const input = parseOrThrow(schema, body);
  if (input.consentVersion !== consent.version) throw CONSENT_OUTDATED(consent.version);
  const donor = input.donor as { email?: string; cpf?: string; phone?: string; birthDate?: string };
  if (input.saveProfile === true) {
    if (!donorProfileOffered(agenda)) throw validationError({ saveProfile: "Cadastro de doador indisponível nesta agenda" });
    if (!donor.cpf || !donor.email || !donor.birthDate) {
      throw validationError({ saveProfile: "Para guardar o cadastro, informe CPF, e-mail e data de nascimento" });
    }
  }
  return {
    input,
    personKey: hasher.personKey({ cpf: donor.cpf, email: donor.email, phone: donor.phone }),
    slotStart: new Date(input.slotStart),
    policy,
    resolution: resolveBooking(policy, donor.email),
  };
}

export type AgeDecision = { ok: true; guardianConsent: boolean } | { ok: false; reason: "INELIGIBLE" | "GUARDIAN_REQUIRED" };

/**
 * Faixa etária da agenda (pura). Idade em anos completos no dia LOCAL do horário (fuso da agenda).
 * Sem política de idade => sempre ok. Fora da faixa => INELIGIBLE; menor de 18 sem `guardianConsent: true`
 * => GUARDIAN_REQUIRED.
 */
export function checkAge(
  agenda: { timezone: string } & AgeFields,
  birthDate: string | undefined,
  slotStart: Date,
  guardianConsent: boolean | undefined,
): AgeDecision {
  const policy = agendaAgePolicy(agenda);
  if (!hasAgePolicy(policy)) return { ok: true, guardianConsent: false };
  // birthDate é REQUIRED pelo schema efetivo; ausente aqui é dado inconsistente => inelegível (fail closed).
  if (!birthDate) return { ok: false, reason: "INELIGIBLE" };
  const age = ageOn(birthDate, toLocal(slotStart, agenda.timezone).date);
  const { min, max } = effectiveAgeRange(policy);
  if (age < min || (max != null && age > max)) return { ok: false, reason: "INELIGIBLE" };
  if (age < LIMITS.adultAge) {
    return guardianConsent === true ? { ok: true, guardianConsent: true } : { ok: false, reason: "GUARDIAN_REQUIRED" };
  }
  return { ok: true, guardianConsent: false };
}

function assertAge(agenda: AgendaWithSchedule, parsed: ParsedAppointment): boolean {
  const donor = parsed.input.donor as { birthDate?: string };
  const decision = checkAge(agenda, donor.birthDate, parsed.slotStart, parsed.input.guardianConsent);
  if (decision.ok === false) throw decision.reason === "INELIGIBLE" ? INELIGIBLE() : GUARDIAN_REQUIRED();
  return decision.guardianConsent;
}

/**
 * Valida as respostas e avalia a elegibilidade (questionário publicado + faixa etária) e o consentimento de saúde.
 * Inelegível => 422 INELIGIBLE (sem detalhe da regra) e nada é persistido. `consent` = global lido SEM cache pelo chamador.
 * Há questionário OU pergunta de campanha servida => `healthConsent: true` é obrigatório (400 por campo).
 */
export async function evaluateAppointment(
  agenda: AgendaWithSchedule,
  parsed: ParsedAppointment,
  consent: Pick<GlobalConsent, "healthConsentText">,
): Promise<PreparedAppointment> {
  const questionnaire = await publishedQuestionnaire(agenda);
  const result = checkEligibility(questionnaire, parsed.input.answers);
  if (result.status === "invalid") throw new CaptacaoError(400, "VALIDATION_ERROR", "Dados inválidos", result.fields);
  if (result.status === "ineligible") throw INELIGIBLE();
  const guardianConsent = assertAge(agenda, parsed);
  // Perguntas de meta/situação da campanha: erro por campo (400) antes de qualquer lock; reconferidas sob o lock no POST.
  const questions = askablePublicQuestions(await loadPublicCampaignQuestions(agenda.campanhaId), consent);
  const campaign = validateCampaignAnswers(questions, parsed.input.campaignAnswers);
  if (campaign.ok === false) throw new CaptacaoError(400, "VALIDATION_ERROR", "Dados inválidos", campaign.fields);
  if (questions != null && parsed.input.healthConsent !== true) throw validationError({ healthConsent: HEALTH_CONSENT_REQUIRED });

  return { ...parsed, answers: result.answers, questionarioId: questionnaire?.id ?? null, triageAlerts: result.alerts, guardianConsent };
}

type Donor = { name: string; email?: string; phone?: string; cpf?: string; birthDate?: string };

/** `inviteToken`: convite apresentado no POST (reconferido SOB O LOCK da campanha fechada: uma troca de link no meio barra o agendamento). */
type PersistContext = { ipHash: string | null; now: Date; inviteToken?: string | null };

/**
 * Grava o agendamento (PENDENTE_CONFIRMACAO ou, nos modos sem confirmação, AGENDADO) com a agenda travada. Toda
 * checagem de vaga acontece dentro da transação. A tentativa imediata de envio do e-mail só acontece depois do commit.
 */
export async function persistAppointment(agenda: AgendaWithSchedule, prepared: PreparedAppointment, ctx: PersistContext) {
  let committed: Awaited<ReturnType<typeof createAppointmentTx>>;
  try {
    committed = await createAppointmentTx(agenda.id, agenda.campanhaId ?? null, prepared, ctx, generateToken());
  } catch (err) {
    // Índice parcial (agenda, pessoa, dia) ativo: corrida de duplicidade que escapou da checagem (a transação foi
    // desfeita: nada gravado, nenhum e-mail). EMAIL_CONFIRM: mesma resposta uniforme do caminho normal; sem
    // confirmação: 409 ALREADY_BOOKED explícito.
    if (prismaCode(err) === "P2002") {
      if (!prepared.resolution.mailerRequired) throw ALREADY_BOOKED();
      return bookingResponse(agenda, prepared.slotStart, ctx.now, prepared.resolution);
    }
    throw err;
  }
  invalidateAvailability(agenda.id);
  notifyEmailQueued(committed.emailId);
  return committed.response;
}

type ActiveForPerson = { id: number; status: string; slotStart: Date; donorEmail: string | null };

/**
 * Aviso de tentativa duplicada para o e-mail do agendamento EXISTENTE (sem token). Mesmo endereço do pedido:
 * o orçamento já foi reservado para ele; outro endereço (mesmo CPF): passa pelo teto daquele destinatário
 * (sem contar para a rede, que já pagou pelo pedido). Teto estourado => SKIPPED, sem mudar a resposta.
 */
async function enqueueDuplicateNotice(
  tx: Client,
  existing: ActiveForPerson,
  agenda: AgendaWithSchedule,
  requestedEmail: string,
  now: Date,
): Promise<number | null> {
  if (!existing.donorEmail) return null;
  const sameAddress = canonicalEmail(existing.donorEmail) === canonicalEmail(requestedEmail);
  const email = await enqueueCaptacaoEmail(
    tx,
    existing,
    "DUPLICATE_ATTEMPT",
    () =>
      renderDuplicateAttempt({
        agendaName: agenda.name,
        slotStart: existing.slotStart,
        timezone: agenda.timezone,
        pendingConfirmation: existing.status === "PENDENTE_CONFIRMACAO",
      }),
    now,
    sameAddress ? { reserved: true } : {},
  );
  return email?.status === "PENDING" ? email.id : null;
}

/** Link do e-mail de confirmação: CAPTACAO_PUBLIC_CONFIRM_URL (se houver) ou a mesma página de consulta. */
function buildConfirmUrl(token: string) {
  return buildManageUrl(process.env.CAPTACAO_PUBLIC_CONFIRM_URL || process.env.CAPTACAO_PUBLIC_BASE_URL, token);
}

function createAppointmentTx(agendaId: number, campanhaId: number | null, prepared: PreparedAppointment, ctx: PersistContext, token: string) {
  const { now } = ctx;
  return db().$transaction(async (tx) => {
    // ORDEM DE LOCK: head do consentimento global (FOR SHARE) ANTES da agenda (FOR UPDATE). Sob o head
    // travado o PUT global espera; a versão vigente lida aqui é a que será gravada.
    const head = await CaptacaoGlobalConsentModel.lockShared(tx);
    // Agenda de campanha: head -> campanha (FOR SHARE) -> agenda. Uma mudança de período/status da campanha (FOR UPDATE) espera
    // os agendamentos em andamento, então nenhum é gravado fora da nova janela. O vínculo só é definido na criação da agenda.
    if (campanhaId != null && !(await CaptacaoCampanhaModel.lockShared(tx, campanhaId))) throw notFound(AGENDA_NOT_FOUND);
    if (!(await CaptacaoAgendaModel.lockForUpdate(tx, agendaId))) throw notFound(AGENDA_NOT_FOUND);
    const consent = await resolveGlobalConsent(tx, head);
    const agenda = await CaptacaoAgendaModel.findById(agendaId, tx);
    // Campanha, aviso e textos globais reavaliados sob os locks: fora do período/status da campanha => 404 (fail-closed).
    if (!agenda || !hasInviteAccess(agenda, ctx.inviteToken) || !isOffered(agenda, consent, now)) throw notFound(AGENDA_NOT_FOUND);
    // A agenda pode ter mudado entre a validação e o lock (questionário publicado, faixa etária, política de
    // e-mail: o CAPTCHA e o formato do corpo dependem dela) e o global, entre a validação e o head travado.
    if ((agenda.publishedQuestionnaireId ?? null) !== prepared.questionarioId) throw AGENDA_CHANGED();
    const policy = agendaDeliveryPolicy(agenda);
    if (policy.donorEmailMode !== prepared.policy.donorEmailMode || policy.confirmationMode !== prepared.policy.confirmationMode) {
      throw AGENDA_CHANGED();
    }
    if (consent.version !== prepared.input.consentVersion) throw CONSENT_OUTDATED(consent.version);
    const guardianConsent = assertAge(agenda, prepared);
    // Metas/situações da campanha lidas sob o lock FOR SHARE (o replace-all do admin espera): se mudaram desde a validação, recomeça.
    const campaignQuestions = askablePublicQuestions(await loadPublicCampaignQuestions(campanhaId, tx), consent);
    const campaignAnswers = validateCampaignAnswers(campaignQuestions, prepared.input.campaignAnswers);
    if (campaignAnswers.ok === false) throw AGENDA_CHANGED();
    // Pergunta de campanha ligada depois da validação: sem o consentimento de saúde no corpo, recomeça (nada é gravado).
    if (campaignQuestions != null && prepared.input.healthConsent !== true) throw AGENDA_CHANGED();

    // Pendentes vencidos liberam a vaga (e a chave pessoa/dia do índice parcial) antes da contagem.
    await CaptacaoAgendamentoModel.expirePending(tx, now, agenda.id);
    const date = toLocal(prepared.slotStart, agenda.timezone).date;
    // Ocupação da grade (inclui COMPARECEU); teto por IP e pessoa/dia só contam agendamento ativo.
    const bookings = await CaptacaoAgendamentoModel.activeInRange(agenda.id, date, date, now, tx);
    const activeBookings = bookings.filter((b) => isActiveBookingStatus(b.status));
    // A duplicidade só é decidida DEPOIS das mesmas checagens de um pedido novo (resposta uniforme).
    const ipCap = captacaoSetting("maxPerIpDay");
    if (ctx.ipHash && ipCap > 0 && activeBookings.filter((b) => b.ipHash === ctx.ipHash).length >= ipCap) throw IP_DAILY_LIMIT();

    const check = checkSlot(scheduleInput(agenda, bookings, now), prepared.slotStart);
    if (check.ok === false) {
      if (check.reason === "SLOT_FULL") throw SLOT_FULL();
      throw new CaptacaoError(400, "INVALID_SLOT", "Horário indisponível", { slotStart: "Horário fora da agenda" });
    }

    const donor = prepared.input.donor as Donor;
    const { resolution } = prepared;
    const duplicate = activeBookings.some((b) => b.personKey === prepared.personKey);
    if (resolution.mailerRequired) {
      // Sem como enfileirar o e-mail não há como confirmar: recusa antes de gravar (rollback desfaz a reserva).
      if (!isMailerEnabled()) throw MAILER_UNAVAILABLE();
      const exceeded = await reserveEmailBudget(tx, donor.email!, { ipHash: ctx.ipHash, enforceIpBudget: true }, now);
      if (exceeded) throw exceeded === IP_CAP ? EMAIL_IP_LIMIT() : EMAIL_RECIPIENT_LIMIT();
      if (duplicate) {
        // Resposta uniforme: indistinguível de um pedido novo (sem token, sem registro).
        const existing = await CaptacaoAgendamentoModel.findActiveForPerson(tx, agenda.id, prepared.personKey, date, now);
        const emailId = existing ? await enqueueDuplicateNotice(tx, existing, agenda, donor.email!, now) : null;
        return { response: bookingResponse(agenda, prepared.slotStart, now, resolution), emailId };
      }
    } else if (duplicate) {
      // Sem confirmação por e-mail não há oráculo a proteger: 409 explícito, sem dados do agendamento existente.
      throw ALREADY_BOOKED();
    }

    const pending = resolution.status === "PENDENTE_CONFIRMACAO";
    const confirmExpiresAt = pending ? confirmDeadline(prepared.slotStart, now) : null;
    // Prova do consentimento de saúde: questionário OU pergunta de campanha (o corpo já foi exigido com healthConsent: true acima).
    const withHealth = prepared.questionarioId != null || campaignQuestions != null;
    // Intenção efetiva do cadastro (adulto, CPF + e-mail, recurso ligado): o dado só vai para o cadastro depois.
    const saveProfile =
      donorProfileOffered(agenda) &&
      profileEligible(
        {
          saveProfile: prepared.input.saveProfile === true,
          profileConsentSha256: consent.proofs.PRIVACY!.sha256,
          donorName: donor.name,
          donorEmail: donor.email ?? null,
          donorCpf: donor.cpf ?? null,
          donorPhone: donor.phone ?? null,
          donorBirthDate: donor.birthDate ?? null,
          guardianConsentAt: guardianConsent ? now : null,
        },
        now,
      );
    const created = await CaptacaoAgendamentoModel.create(tx, {
      agendaId: agenda.id,
      questionarioId: prepared.questionarioId,
      triageAlerts: prepared.triageAlerts.length ? prepared.triageAlerts : undefined,
      slotStart: prepared.slotStart,
      slotDate: dateKeyToDb(date),
      status: resolution.status,
      confirmExpiresAt,
      ...(pending ? {} : { confirmedAt: now }),
      tokenHash: hashToken(token),
      personKey: prepared.personKey,
      donorName: donor.name,
      donorEmail: donor.email ?? null,
      donorPhone: donor.phone ?? null,
      donorCpf: donor.cpf ?? null,
      donorBirthDate: donor.birthDate ? dateKeyToDb(donor.birthDate) : null,
      consentVersion: consent.version!,
      consentSource: "GLOBAL",
      consentGlobalVersionId: consent.proofs.PRIVACY!.id,
      // sha256 gravado na própria versão (prova imutável), nunca recalculado do texto corrente.
      consentNoticeSha256: consent.proofs.PRIVACY!.sha256,
      consentAt: now,
      healthConsentAt: withHealth ? now : null,
      healthConsentSha256: withHealth ? consent.proofs.HEALTH!.sha256 : null,
      guardianConsentAt: guardianConsent ? now : null,
      guardianConsentSha256: guardianConsent ? consent.proofs.GUARDIAN!.sha256 : null,
      saveProfile,
      profileConsentSha256: saveProfile ? consent.proofs.PRIVACY!.sha256 : null,
      ipHash: ctx.ipHash,
      respostas: { create: prepared.answers.map((a) => ({ perguntaId: a.perguntaId, value: a.value })) },
      metaRespostas: {
        create: [
          ...campaignAnswers.metas.map((m) => ({ metaId: m.metaId, metaOpcaoId: m.opcaoId })),
          ...campaignAnswers.situacaoIds.map((situacaoId) => ({ situacaoId })),
        ],
      },
    });
    // Veio do link da convocação por WhatsApp: o link vira usado junto com o agendamento (rollback desfaz os dois). Opcional e silencioso.
    if (prepared.input.convocacaoToken) await marcarLinkConvocacaoUsado(tx, currentEmpresaId(), prepared.input.convocacaoToken, now);

    if (pending) {
      const email = await enqueueCaptacaoEmail(
        tx,
        created,
        "CONFIRMATION_REQUEST",
        () =>
          renderConfirmationRequest({
            agendaName: agenda.name,
            slotStart: prepared.slotStart,
            timezone: agenda.timezone,
            expiresAt: confirmExpiresAt!,
            confirmUrl: buildConfirmUrl(token),
            custom: { subject: agenda.confirmRequestSubject, body: agenda.confirmRequestBody },
          }),
        now,
        { reserved: true },
      );
      // Sem o e-mail não há como confirmar: desfaz tudo em vez de prender a vaga até expirar.
      if (email?.status !== "PENDING") throw MAILER_UNAVAILABLE();
      return { response: bookingResponse(agenda, prepared.slotStart, now, resolution), emailId: email.id };
    }

    // Sem confirmação: já AGENDADO. O aviso (só se há e-mail) é melhor esforço: SMTP desligado ou teto estourado
    // gravam SKIPPED e o agendamento segue; nunca 503/429 por e-mail.
    const email = resolution.firstEmail
      ? await enqueueCaptacaoEmail(
          tx,
          created,
          resolution.firstEmail,
          () => renderConfirmationContent(donor.name, agenda, prepared.slotStart, token),
          now,
          { ipHash: ctx.ipHash, enforceIpBudget: true },
        )
      : null;
    const queued = email?.status === "PENDING";
    const emailStatus: EmailStatus = !resolution.firstEmail ? "NONE" : queued ? "PENDING" : "SKIPPED";
    return {
      response: bookingResponse(agenda, prepared.slotStart, now, resolution, { manageToken: token, emailStatus }),
      emailId: queued ? email.id : null,
    };
  });
}

/** Corpo do e-mail CONFIRMATION (instruções + link de consulta/cancelamento), do confirmar e do agendar direto. */
function renderConfirmationContent(
  donorName: string | null,
  agenda: { name: string; timezone: string; instructions: string | null; confirmedSubject: string | null; confirmedBody: string | null },
  slotStart: Date,
  token: string,
) {
  return renderConfirmation({
    donorName: donorName ?? "",
    agendaName: agenda.name,
    slotStart,
    timezone: agenda.timezone,
    instructions: agenda.instructions,
    manageUrl: buildManageUrl(process.env.CAPTACAO_PUBLIC_BASE_URL, token),
    custom: { subject: agenda.confirmedSubject, body: agenda.confirmedBody },
  });
}

// ─── Consulta, confirmação e cancelamento ───────────────────────────────────

async function findByToken(token: string) {
  if (!isWellFormedToken(token)) throw notFound(APPOINTMENT_NOT_FOUND);
  const row = await CaptacaoAgendamentoModel.findByTokenHash(hashToken(token));
  if (!row || row.anonymizedAt) throw notFound(APPOINTMENT_NOT_FOUND);
  return row;
}

export async function getAppointmentByToken(token: string, now: Date) {
  const row = await findByToken(token);
  return toPublicAppointment(row, row.agenda, now);
}

/**
 * Confirmação pelo link do e-mail (double opt-in). PENDENTE_CONFIRMACAO no prazo -> AGENDADO, o pedido de
 * confirmação perde o corpo e o e-mail CONFIRMATION (com instruções e link de consulta/cancelamento) entra no
 * outbox. Idempotente: já confirmado (ou com presença registrada) => 200 sem novo e-mail.
 * Prazo vencido => 410 CONFIRMATION_EXPIRED (a vaga já foi liberada); cancelado => 409 NOT_CONFIRMABLE.
 */
export async function confirmByToken(token: string, now: Date) {
  const row = await findByToken(token);
  if (row.status === "EXPIRADO") throw CONFIRMATION_EXPIRED();
  if (row.status === "CANCELADO") throw NOT_CONFIRMABLE();
  if (row.status !== "PENDENTE_CONFIRMACAO") {
    return { appointment: toPublicAppointment(row, row.agenda, now), alreadyConfirmed: true, emailStatus: null };
  }
  if (pendingExpired(row, now)) {
    await CaptacaoAgendamentoModel.expirePending(db(), now, row.agendaId);
    invalidateAvailability(row.agendaId);
    throw CONFIRMATION_EXPIRED();
  }

  const outcome = await db().$transaction(async (tx) => {
    if (!(await CaptacaoAgendamentoModel.confirmPending(tx, row.id, now))) return { confirmed: false as const };
    // E-mail verificado pelo clique: o cadastro (se o titular marcou a caixa) pode ser criado/atualizado.
    if (row.saveProfile) await saveProfileFromAppointment(tx, row, now);
    await CaptacaoEmailOutboxModel.clearConfirmations(tx, [row.id], now, "CONFIRMED", ["CONFIRMATION_REQUEST"]);
    const email = await enqueueCaptacaoEmail(
      tx,
      row,
      "CONFIRMATION",
      () => renderConfirmationContent(row.donorName, row.agenda, row.slotStart, token),
      now,
    );
    return { confirmed: true as const, emailId: email?.status === "PENDING" ? email.id : null };
  });

  if (!outcome.confirmed) {
    // Perdeu a corrida: outra confirmação (idempotente) ou a expiração/cancelamento chegou antes.
    const current = await CaptacaoAgendamentoModel.findByIdWithAgenda(row.id);
    if (current?.status === "AGENDADO") {
      return { appointment: toPublicAppointment(current, current.agenda, now), alreadyConfirmed: true, emailStatus: null };
    }
    throw current?.status === "CANCELADO" ? NOT_CONFIRMABLE() : CONFIRMATION_EXPIRED();
  }
  notifyEmailQueued(outcome.emailId);
  return {
    appointment: toPublicAppointment({ ...row, status: "AGENDADO" }, row.agenda, now),
    alreadyConfirmed: false,
    emailStatus: outcome.emailId ? ("PENDING" as const) : ("SKIPPED" as const),
  };
}

export type CancelOutcome = "cancelled" | "already" | "not_cancellable" | "not_found";

export type CancelOptions = {
  /** Só cancela se o horário ainda não começou (condição no UPDATE). Rotas públicas. */
  onlyFuture?: boolean;
  /** Enfileira o e-mail de cancelamento (padrão true; nunca para pendente: endereço não verificado). */
  notify?: boolean;
  /** Rede (ipHash) do portador do token: aplica o teto por rede ao e-mail de cancelamento. */
  ipHash?: string | null;
};

/**
 * Cancelamento dentro de uma transação: AGENDADO/pendente no prazo -> CANCELADO, apaga as respostas do
 * questionário (dado de saúde sem finalidade após o cancelamento), tira o corpo dos e-mails com o link do
 * token e enfileira o e-mail de cancelamento (só se estava confirmado). Devolve o resultado e o id do
 * e-mail a disparar pós-commit.
 */
async function cancelInTx(tx: Client, id: number, now: Date, opts: CancelOptions) {
  const from = await CaptacaoAgendamentoModel.markCancelled(tx, id, now, { onlyFuture: opts.onlyFuture });
  const row = await CaptacaoAgendamentoModel.findByIdWithAgenda(id, tx);
  if (!row) return { outcome: "not_found" as const, emailId: null, agendaId: null };
  if (!from) {
    const outcome = row.status === "CANCELADO" ? ("already" as const) : ("not_cancellable" as const);
    return { outcome, emailId: null, agendaId: row.agendaId };
  }
  await CaptacaoAgendamentoModel.deleteRespostas(tx, [id]);
  await CaptacaoCampanhaMetaModel.discardAnswers(tx, [id], { keepAggregate: false });
  await CaptacaoEmailOutboxModel.clearConfirmations(tx, [id], now, "CANCELLED");
  if (opts.notify === false || from !== "AGENDADO") return { outcome: "cancelled" as const, emailId: null, agendaId: row.agendaId };
  const email = await enqueueCaptacaoEmail(
    tx,
    row,
    "CANCELLATION",
    () =>
      renderCancellation({
        donorName: row.donorName,
        agendaName: row.agenda.name,
        slotStart: row.slotStart,
        timezone: row.agenda.timezone,
      }),
    now,
    opts.ipHash ? { ipHash: opts.ipHash, enforceIpBudget: true } : {},
  );
  return { outcome: "cancelled" as const, emailId: email?.status === "PENDING" ? email.id : null, agendaId: row.agendaId };
}

/**
 * AGENDADO/pendente -> CANCELADO (com a limpeza de cancelInTx) e e-mail de cancelamento, na mesma transação.
 * Idempotente: já cancelado => "already" (sem novo e-mail). Usado pelo público e pelo admin.
 */
export async function cancelAppointment(id: number, now: Date, opts: CancelOptions = {}): Promise<CancelOutcome> {
  const { outcome, emailId, agendaId } = await db().$transaction((tx) => cancelInTx(tx, id, now, opts));
  // Vaga liberada: a disponibilidade em cache cai depois do commit.
  if (outcome === "cancelled") invalidateAvailability(agendaId);
  notifyEmailQueued(emailId);
  return outcome;
}

const NOT_CANCELLABLE = (message = "Este agendamento não pode mais ser cancelado") =>
  new CaptacaoError(409, "NOT_CANCELLABLE", message);

export async function cancelByToken(token: string, now: Date, ipHash: string | null = null) {
  const row = await findByToken(token);
  if (holdsSlot(row, now)) {
    if (row.slotStart.getTime() <= now.getTime()) throw NOT_CANCELLABLE("O horário deste agendamento já passou");
    const outcome = await cancelAppointment(row.id, now, { onlyFuture: true, ipHash });
    if (outcome === "not_found") throw notFound(APPOINTMENT_NOT_FOUND);
    if (outcome === "not_cancellable") throw NOT_CANCELLABLE();
  } else if (row.status !== "CANCELADO") {
    throw NOT_CANCELLABLE();
  }
  return toPublicAppointment({ ...row, status: "CANCELADO" }, row.agenda, now);
}

/**
 * Exclusão pelo titular (LGPD art. 18, VI) com o token do e-mail: cancela se ainda for futuro (sem e-mail
 * de cancelamento: o titular pediu para apagar o contato) e anonimiza, tudo numa transação, com registro
 * de auditoria SELF_ERASE (só ids). Apaga também o cadastro de doador do par CPF + e-mail do agendamento, se houver. Vale também para pendente. Idempotente no efeito: depois da exclusão
 * o token deixa de existir (token_hash anonimizado), então repetir responde 404 genérico sem mudar nada.
 */
export async function eraseByToken(token: string, now: Date) {
  const row = await findByToken(token);
  await db().$transaction(async (tx) => {
    if (holdsSlot(row, now) && row.slotStart.getTime() > now.getTime()) {
      await cancelInTx(tx, row.id, now, { onlyFuture: true, notify: false });
    }
    // Antes de anonimizar (depois o CPF/e-mail somem): apaga também o cadastro de doador do par.
    await eraseProfileOfAppointment(tx, row, { by: "SELF", userId: null }, now);
    // Pedido do titular: as respostas às metas da campanha são descartadas SEM entrar no agregado (keepAggregate: false).
    await anonymizeInTx(tx, [row.id], now, { keepAggregate: false });
    await audit("SELF_ERASE", null, now, [{ agendaId: row.agendaId, agendamentoId: row.id }], tx);
  });
  invalidateAvailability(row.agendaId);
  return { deleted: true as const };
}
