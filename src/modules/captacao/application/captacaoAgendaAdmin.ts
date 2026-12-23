/**
 * Regras de negócio do admin da Captação: agendas (com validação unidade/serviço), regras de atendimento,
 * bloqueios, preview, questionário versionado e gestão de agendamentos.
 *
 * LGPD: os textos de consentimento são GLOBAIS (captacaoConsentGlobal); agenda ACTIVE exige o global completo
 * (aviso; saúde se há questionário publicado; responsável se aceita menores), avaliado no estado final e com o
 * head do global travado FOR SHARE antes da agenda (ordem de lock head -> agenda). Todo acesso/ação sobre
 * agendamentos vai para a auditoria. Com faixa etária / menores, a data de nascimento passa a ser REQUIRED
 * (normalizado ao gravar).
 */
import type { CaptacaoAgenda, CaptacaoAgendaRegra, CaptacaoBloqueio, Prisma } from "@prisma/client";
import { db } from "../../../platform/db/prisma.ts";
import { CaptacaoAgendaModel, type AgendaWithSchedule } from "../infra/CaptacaoAgenda.ts";
import { CaptacaoCampanhaModel } from "../infra/CaptacaoCampanha.ts";
import { CaptacaoAgendamentoModel, type CalendarFilter, type AppointmentDetail, type AppointmentListRow, type DayListRow, type DaySearch } from "../infra/CaptacaoAgendamento.ts";
import { CaptacaoEmailOutboxModel } from "../infra/CaptacaoEmailOutbox.ts";
import { CaptacaoGlobalConsentModel } from "../infra/CaptacaoGlobalConsent.ts";
import { CaptacaoQuestionarioModel, type QuestionarioFull } from "../infra/CaptacaoQuestionario.ts";
import {
  AdminAppointmentsQuerySchema,
  AdminCalendarItemsQuerySchema,
  AdminCalendarSummaryQuerySchema,
  CALENDAR_ITEMS_MAX,
  type AdminCalendarItemsResponse,
  type AdminCalendarSummaryDay,
  type AdminCalendarSummaryResponse,
  AdminDayAppointmentsQuerySchema,
  AdminDayAppointmentsSearchSchema,
  AgendaInputSchema,
  type AgendaInput,
  type AgendaRegraInput,
  type BloqueioInput,
  AgendaRegrasPutSchema,
  AgendaUpdateSchema,
  AppointmentStatusPatchSchema,
  AvailabilityQuerySchema,
  BloqueiosPutSchema,
  DAY_APPOINTMENTS_DEFAULT_TZ,
  DAY_SEARCH_NAME_MIN,
  EmailSchema,
  LIMITS,
  DonorProfileLookupSchema,
  type DonorProfileLookupInput,
  PersonSearchSchema,
  QuestionarioInputSchema,
  RequiredFieldsSchema,
  agendaAgePolicy,
  consentTextErrors,
  effectiveRequiredFields,
  legacyConsentFieldErrors,
  maskCpf,
  onlyDigits,
  privacyNoticeError,
  type AdminDayAppointmentItem,
  type AttendanceTicket,
  type AgendaUpdate,
  type RequiredFields,
} from "../domain/captacao.ts";
import {
  DEFAULT_DELIVERY_POLICY,
  agendaDeliveryPolicy,
  deliveryPolicyError,
  normalizeDeliveryPolicy,
  type ConfirmationMode,
  type DeliveryPolicy,
  type DonorEmailMode,
} from "../domain/captacaoDelivery.ts";
import type { CaptacaoLevel } from "../domain/permissions.ts";
import { audit } from "./captacaoAudit.ts";
import { eraseProfile, eraseProfileOfAppointment, findProfileMeta } from "./captacaoDonor.ts";
import { chamada, type Tx } from "../../chamada/public/index.ts";
import { invalidateAvailability } from "./captacaoAvailabilityCache.ts";
import { cancelAppointment, effectiveStatus, holdsSlot, scheduleInput } from "./captacaoBooking.ts";
import { EMPTY_GLOBAL_CONSENT, resolveGlobalConsent, type GlobalConsent } from "./captacaoConsentGlobal.ts";
import { CaptacaoError, checkViolation, notFound, parseOrThrow, prismaCode, validationError } from "./captacaoErrors.ts";
import { anonymizeAppointmentNow } from "../infra/captacaoRetention.ts";
import { addDays, computeAvailability, toDateKey, toLocal } from "./captacaoSlots.ts";
import { requireCaptacaoHasher } from "../infra/captacaoToken.ts";
import { notifyEmailQueued } from "../infra/emailWorker.ts";
import { isMailerEnabled } from "../../../platform/mail/mailer.ts";

const AGENDA_NOT_FOUND = "Agenda não encontrada";
const APPOINTMENT_NOT_FOUND = "Agendamento não encontrado";
const DEFAULT_PREVIEW_DAYS = 14;
/** Teto do cancelamento em lote por ipHash (uma chamada). */
const BULK_CANCEL_MAX = 200;

// ─── DTOs ───────────────────────────────────────────────────────────────────

const toRegraDto = (r: CaptacaoAgendaRegra) => ({
  id: r.id,
  kind: r.kind,
  weekday: r.weekday,
  date: r.date ? toDateKey(r.date) : null,
  startTime: r.startTime,
  endTime: r.endTime,
  /** Intervalo do bloco desta janela (obrigatório; vive só na regra). */
  slotIntervalMinutes: r.slotIntervalMinutes,
  slotCapacity: r.slotCapacity,
  dailyCapacity: r.dailyCapacity,
});

const toBloqueioDto = (b: CaptacaoBloqueio) => ({
  id: b.id,
  date: toDateKey(b.date),
  startTime: b.startTime,
  endTime: b.endTime,
  reason: b.reason,
});

export function toAgendaDto(a: CaptacaoAgenda & Partial<Pick<AgendaWithSchedule, "regras" | "bloqueios">>) {
  return {
    id: a.id,
    slug: a.slug,
    name: a.name,
    description: a.description,
    unitId: a.unitId,
    serviceId: a.serviceId,
    status: a.status,
    /** Campanha de origem (null = agenda avulsa). Só é definida na geração de agenda da campanha. */
    campanhaId: a.campanhaId ?? null,
    timezone: a.timezone,
    slotCapacity: a.slotCapacity,
    dailyCapacity: a.dailyCapacity,
    minAdvanceMinutes: a.minAdvanceMinutes,
    maxAdvanceDays: a.maxAdvanceDays,
    instructions: a.instructions,
    requiredFields: a.requiredFields,
    minAge: a.minAge,
    maxAge: a.maxAge,
    acceptsMinors: a.acceptsMinors,
    /** Política de e-mail do doador: REQUIRED | OPTIONAL | OFF. */
    donorEmailMode: a.donorEmailMode,
    /** EMAIL_CONFIRM | NOTIFY_ONLY. */
    confirmationMode: a.confirmationMode,
    /** Textos de e-mail personalizados (null = padrão). */
    confirmRequestSubject: a.confirmRequestSubject,
    confirmRequestBody: a.confirmRequestBody,
    confirmedSubject: a.confirmedSubject,
    confirmedBody: a.confirmedBody,
    publishedQuestionnaireId: a.publishedQuestionnaireId,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
    ...(a.regras ? { regras: a.regras.map(toRegraDto) } : {}),
    ...(a.bloqueios ? { bloqueios: a.bloqueios.map(toBloqueioDto) } : {}),
  };
}

/** Questionário completo para o editor (inclui as regras, que só o admin vê). */
export function toQuestionarioDto(q: QuestionarioFull | null) {
  if (!q) return null;
  const keyById = new Map(q.perguntas.map((p) => [p.id, p.key]));
  return {
    id: q.id,
    version: q.version,
    status: q.status,
    title: q.title,
    publishedAt: q.publishedAt,
    perguntas: q.perguntas.map((p) => ({
      key: p.key,
      text: p.text,
      helpText: p.helpText,
      type: p.type,
      required: p.required,
      opcoes: p.opcoes.map((o) => ({ value: o.value, label: o.label })),
    })),
    regras: q.regras.map((r) => ({
      perguntaKey: keyById.get(r.perguntaId) ?? null,
      operator: r.operator,
      value: r.value,
      description: r.description,
      action: r.action,
    })),
  };
}

/** Status mostrado: pendente vencido (ainda não varrido) já aparece como EXPIRADO. */
const shownStatus = (r: { status: string; slotStart: Date; confirmExpiresAt: Date | null }) => effectiveStatus(r, new Date());

const toAppointmentListDto = (r: AppointmentListRow) => ({
  id: r.id,
  agendaId: r.agendaId,
  slotStart: r.slotStart,
  slotDate: toDateKey(r.slotDate),
  status: shownStatus(r),
  donorName: r.donorName,
  donorEmail: r.donorEmail,
  donorPhone: r.donorPhone,
  donorCpf: maskCpf(r.donorCpf),
  createdAt: r.createdAt,
  confirmExpiresAt: r.confirmExpiresAt,
  confirmedAt: r.confirmedAt,
  cancelledAt: r.cancelledAt,
  anonymized: r.anonymizedAt != null,
});

/** Item da lista do dia: SEM e-mail e telefone (minimização; ver AdminDayAppointmentItem). */
const toDayItemDto = (r: DayListRow): AdminDayAppointmentItem => ({
  id: r.id,
  agendaId: r.agendaId,
  slotStart: r.slotStart.toISOString(),
  slotDate: toDateKey(r.slotDate),
  status: shownStatus(r) as AdminDayAppointmentItem["status"],
  donorName: r.donorName,
  donorCpf: maskCpf(r.donorCpf),
  createdAt: r.createdAt.toISOString(),
  confirmExpiresAt: r.confirmExpiresAt?.toISOString() ?? null,
  confirmedAt: r.confirmedAt?.toISOString() ?? null,
  cancelledAt: r.cancelledAt?.toISOString() ?? null,
  anonymized: r.anonymizedAt != null,
  triageAlerts: Array.isArray(r.triageAlerts) ? r.triageAlerts.filter((a): a is string => typeof a === "string") : [],
  agendaName: r.agenda.name,
  agendaTimezone: r.agenda.timezone,
  unitId: r.agenda.unitId,
  serviceId: r.agenda.serviceId,
});

const toAppointmentDetailDto = (r: AppointmentDetail, sameIpActive: number) => ({
  id: r.id,
  agendaId: r.agendaId,
  slotStart: r.slotStart,
  slotDate: toDateKey(r.slotDate),
  status: shownStatus(r),
  donorName: r.donorName,
  donorEmail: r.donorEmail,
  donorPhone: r.donorPhone,
  donorCpf: r.donorCpf,
  donorBirthDate: r.donorBirthDate ? toDateKey(r.donorBirthDate) : null,
  consentVersion: r.consentVersion,
  consentSource: r.consentSource,
  consentNoticeSha256: r.consentNoticeSha256,
  consentAt: r.consentAt,
  healthConsentAt: r.healthConsentAt,
  healthConsentSha256: r.healthConsentSha256,
  guardianConsentAt: r.guardianConsentAt,
  guardianConsentSha256: r.guardianConsentSha256,
  createdAt: r.createdAt,
  confirmExpiresAt: r.confirmExpiresAt,
  confirmedAt: r.confirmedAt,
  cancelledAt: r.cancelledAt,
  anonymized: r.anonymizedAt != null,
  questionarioVersion: r.questionario?.version ?? null,
  /** Outros agendamentos ativos futuros da mesma agenda vindos da mesma rede (sinal de abuso; sem expor o ipHash). */
  sameIpActive,
  respostas: r.respostas.map((a) => ({ key: a.pergunta.key, text: a.pergunta.text, type: a.pergunta.type, value: a.value })),
  /** Status dos e-mails (sem destinatário nem corpo). */
  emails: r.emails.map((e) => ({
    id: e.id,
    kind: e.kind,
    status: e.status,
    attempts: e.attempts,
    lastError: e.lastError,
    nextAttemptAt: e.nextAttemptAt,
    sentAt: e.sentAt,
    createdAt: e.createdAt,
  })),
});

// ─── Agendas ────────────────────────────────────────────────────────────────

/** Unidade existe e está ativa; serviço existe, está ativo e pertence à unidade (sem FK no banco). */
export async function assertServiceBelongsToUnit(unitId: number, serviceId: number) {
  const [unit, service] = await Promise.all([chamada.findUnit(unitId), chamada.findService(serviceId)]);
  const fields: Record<string, string> = {};
  if (!unit) fields.unitId = "Unidade não encontrada";
  else if (!unit.isActive) fields.unitId = "Unidade inativa";
  if (!service) fields.serviceId = "Serviço não encontrado";
  else if (!service.isActive) fields.serviceId = "Serviço inativo";
  else if (service.unitId !== unitId) fields.serviceId = "Serviço não pertence à unidade";
  if (Object.keys(fields).length) throw validationError(fields);
}

export const SLUG_TAKEN = () => new CaptacaoError(409, "SLUG_TAKEN", "Já existe uma agenda com este endereço", { slug: "Em uso" });

async function requireAgenda(id: number): Promise<AgendaWithSchedule> {
  const agenda = await CaptacaoAgendaModel.findById(id);
  if (!agenda) throw notFound(AGENDA_NOT_FOUND);
  return agenda;
}

export async function listAgendas(query: { unitId?: string; serviceId?: string; status?: string; semCampanha?: string }) {
  const id = (raw?: string) => (raw && /^\d{1,9}$/.test(raw) ? Number(raw) : undefined);
  const rows = await CaptacaoAgendaModel.findAll({
    unitId: id(query.unitId),
    serviceId: id(query.serviceId),
    status: query.status?.toUpperCase(),
    semCampanha: query.semCampanha === "true",
  });
  return rows.map((a) => toAgendaDto(a));
}

export async function getAgenda(id: number) {
  return toAgendaDto(await requireAgenda(id));
}

/** Estado final relevante para as regras de consentimento/idade. */
type AgendaFinalState = {
  status?: string;
  publishedQuestionnaireId?: number | null;
  minAge?: number | null;
  maxAge?: number | null;
  acceptsMinors?: boolean | null;
  /** Política de e-mail (já normalizada) e campos do doador finais: o CPF é a identidade sem e-mail obrigatório. */
  donorEmailMode?: DonorEmailMode;
  confirmationMode?: ConfirmationMode;
  requiredFields?: RequiredFields;
};

type FinalConsent = Pick<GlobalConsent, "privacyNotice" | "healthConsentText" | "guardianConsentText">;

/**
 * Estado final inválido => 400 com `fields`: faixa etária (min <= max) e, se ACTIVE, o consentimento GLOBAL
 * completo (aviso; saúde se há questionário publicado; responsável se aceita menores). Política de e-mail: EMAIL_CONFIRM
 * exige e-mail REQUIRED; com e-mail OPTIONAL/OFF o CPF precisa ser REQUIRED (`requiredFields.cpf`).
 */
function assertAgendaFinalState(a: AgendaFinalState, consent: FinalConsent) {
  const fields: Record<string, string> = {};
  const status = a.status ?? "DRAFT";
  const noticeError = privacyNoticeError(status, consent.privacyNotice);
  if (noticeError) fields.privacyNotice = noticeError;
  if (a.minAge != null && a.maxAge != null && a.minAge > a.maxAge) fields.maxAge = "Idade mínima deve ser menor ou igual à máxima";
  Object.assign(
    fields,
    consentTextErrors({
      status,
      publishedQuestionnaireId: a.publishedQuestionnaireId ?? null,
      healthConsentText: consent.healthConsentText,
      guardianConsentText: consent.guardianConsentText,
      ...agendaAgePolicy(a),
    }),
  );
  Object.assign(
    fields,
    deliveryPolicyError(
      {
        donorEmailMode: a.donorEmailMode ?? DEFAULT_DELIVERY_POLICY.donorEmailMode,
        confirmationMode: a.confirmationMode ?? DEFAULT_DELIVERY_POLICY.confirmationMode,
      },
      a.requiredFields?.cpf,
    ),
  );
  if (Object.keys(fields).length) throw validationError(fields);
}

/** Corpo de agenda com campo de consentimento legado (agora global) => 400 explícito, nunca ignorado. */
export function assertNoLegacyConsentFields(body: unknown) {
  const legacy = legacyConsentFieldErrors(body);
  if (Object.keys(legacy).length) throw validationError(legacy);
}

/** Com faixa etária / menores, a data de nascimento é gravada como REQUIRED (nunca "não pedir"). */
function normalizedRequiredFields(requiredFields: unknown, a: Pick<AgendaFinalState, "minAge" | "maxAge" | "acceptsMinors">): RequiredFields {
  const parsed = RequiredFieldsSchema.safeParse(requiredFields ?? {});
  return effectiveRequiredFields(parsed.success ? parsed.data : {}, agendaAgePolicy(a));
}

/**
 * Migration B (20261030000004) pendente: os CHECKs antigos de consentimento por agenda ainda existem e barram
 * agenda ACTIVE sem `privacy_notice` na linha. Vira 503 claro (problema de implantação, não do cliente) em vez de
 * 500 genérico. Outras violações de CHECK seguem como erro inesperado.
 */
export function mapPendingConsentMigration(err: unknown): never {
  const violation = checkViolation(err);
  if (violation && (!violation.constraint || /^captacao_agendas_active_/.test(violation.constraint))) {
    throw new CaptacaoError(
      503,
      "CONSENT_MIGRATION_PENDING",
      "Configuração do banco pendente (migration 20261030000004); contate o administrador do sistema",
    );
  }
  throw err;
}

/** Extras da criação de agenda (hoje, só a geração a partir de campanha): vínculo e agenda de atendimento já validados. */
export type CreateAgendaExtras = { campanhaId?: number | null; regras?: AgendaRegraInput[]; bloqueios?: BloqueioInput[] };

/** Trava o head do consentimento global (FOR SHARE, primeiro lock da ordem head -> campanha -> agenda) e entrega o vigente. */
export async function lockGlobalConsent(tx: Prisma.TransactionClient): Promise<GlobalConsent> {
  return resolveGlobalConsent(tx, await CaptacaoGlobalConsentModel.lockShared(tx));
}

/**
 * Valida o ESTADO FINAL da agenda contra o consentimento global (já travado pelo chamador) e grava a agenda com, se
 * houver, o vínculo à campanha, as regras e os bloqueios. Mesma validação e mesmo comportamento de createAgenda:
 * fonte única para a criação avulsa e para a geração a partir de campanha.
 */
export async function createAgendaInTx(
  tx: Prisma.TransactionClient,
  input: AgendaInput,
  consent: GlobalConsent,
  extras: CreateAgendaExtras = {},
): Promise<CaptacaoAgenda> {
  const policy = normalizeDeliveryPolicy({ donorEmailMode: input.donorEmailMode, confirmationMode: input.confirmationMode });
  const fields = normalizedRequiredFields(input.requiredFields, input);
  const requiredFields = fields as Prisma.InputJsonValue;
  assertAgendaFinalState({ ...input, ...policy, requiredFields: fields, publishedQuestionnaireId: null }, consent);
  // tsconfig sem strict: o zod infere tudo opcional; o parse do chamador garante os obrigatórios.
  const data = {
    ...input,
    ...policy,
    requiredFields,
    ...(extras.campanhaId != null ? { campanhaId: extras.campanhaId } : {}),
  } as Prisma.CaptacaoAgendaUncheckedCreateInput;
  const created = await CaptacaoAgendaModel.create(data, tx);
  if (extras.regras?.length) await CaptacaoAgendaModel.replaceRegras(tx, created.id, extras.regras);
  if (extras.bloqueios?.length) await CaptacaoAgendaModel.replaceBloqueios(tx, created.id, extras.bloqueios);
  return created;
}

export async function createAgenda(body: unknown) {
  assertNoLegacyConsentFields(body);
  const input = parseOrThrow(AgendaInputSchema, body);
  await assertServiceBelongsToUnit(input.unitId, input.serviceId);
  try {
    // ORDEM DE LOCK: head do consentimento global (FOR SHARE) antes de gravar (evita corrida com o PUT global).
    const created = await db().$transaction(async (tx) => createAgendaInTx(tx, input, await lockGlobalConsent(tx)));
    return toAgendaDto(created);
  } catch (err) {
    if (prismaCode(err) === "P2002") throw SLUG_TAKEN();
    return mapPendingConsentMigration(err);
  }
}

/**
 * Atualização com head do consentimento global (FOR SHARE) e agenda (FOR UPDATE) travados, nessa ordem
 * (serializa com a criação de agendamento e com o PUT global): valida o estado final (global completo se ACTIVE,
 * faixa etária, política de e-mail). Campos de consentimento no corpo são recusados (o consentimento é global).
 * Mudança da política de e-mail é auditada (UPDATE_DELIVERY_POLICY, só modos e contagem) e a resposta traz
 * `deliveryPolicyChange` com os pendentes de confirmação, que seguem válidos pelo e-mail já enviado.
 */
export async function updateAgenda(id: number, body: unknown, actor: Actor) {
  assertNoLegacyConsentFields(body);
  const patch = parseOrThrow(AgendaUpdateSchema, body);
  const current = await requireAgenda(id);
  if (patch.unitId !== undefined || patch.serviceId !== undefined) {
    await assertServiceBelongsToUnit(patch.unitId ?? current.unitId, patch.serviceId ?? current.serviceId);
  }
  try {
    const updated = await withLockedAgenda(
      id,
      async (tx, consent) => {
        const locked = await CaptacaoAgendaModel.findById(id, tx);
        if (!locked) throw notFound(AGENDA_NOT_FOUND);
        await assertCampaignLockedFields(locked, patch, tx);
        const final = finalAgendaState(locked, patch);
        const { requiredFields, ...restAll } = patch;
        const finalFields = normalizedRequiredFields(requiredFields !== undefined ? requiredFields : locked.requiredFields, final);
        assertAgendaFinalState({ ...final, requiredFields: finalFields }, consent);

        const data: Prisma.CaptacaoAgendaUncheckedUpdateInput = { ...restAll };
        delete data.donorEmailMode;
        delete data.confirmationMode;
        const before = agendaDeliveryPolicy(locked);
        const after = finalPolicy(final);
        const policyChanged = after.donorEmailMode !== before.donorEmailMode || after.confirmationMode !== before.confirmationMode;
        if (policyChanged) Object.assign(data, after);
        const fieldsChanged = requiredFields !== undefined || JSON.stringify(finalFields) !== JSON.stringify(locked.requiredFields ?? {});
        if (fieldsChanged) data.requiredFields = finalFields as Prisma.InputJsonValue;
        const saved = await CaptacaoAgendaModel.update(id, data, tx);
        if (!policyChanged) return { saved, change: null };
        const pendingConfirmations = await CaptacaoAgendamentoModel.countPending(id, actor.now, tx);
        const change = { from: before, to: after, pendingConfirmations };
        await audit("UPDATE_DELIVERY_POLICY", actor.userId, actor.now, [{ agendaId: id, details: change }], tx);
        return { saved, change };
      },
      { withConsent: true },
    );
    invalidateAvailability(id);
    return { ...toAgendaDto(updated.saved), ...(updated.change ? { deliveryPolicyChange: updated.change } : {}) };
  } catch (err) {
    if (prismaCode(err) === "P2002") throw SLUG_TAKEN();
    if (prismaCode(err) === "P2025") throw notFound(AGENDA_NOT_FOUND);
    return mapPendingConsentMigration(err);
  }
}

const AGENDA_LOCKED_LABEL = { unitId: "unidade", serviceId: "serviço", timezone: "fuso" } as const;

/**
 * Agenda vinculada a campanha: unidade, serviço e fuso são os da campanha (a oferta usa o fuso da agenda para o período
 * da campanha). Trocar qualquer um deles (valor diferente do atual) para um valor que diverge do da campanha => 409 CAMPAIGN_LOCKED_FIELDS.
 */
async function assertCampaignLockedFields(locked: CaptacaoAgenda, patch: AgendaUpdate, tx: Prisma.TransactionClient) {
  if (locked.campanhaId == null) return;
  const campaign = await CaptacaoCampanhaModel.findById(locked.campanhaId, tx);
  if (!campaign) return;
  const fields = (Object.keys(AGENDA_LOCKED_LABEL) as (keyof typeof AGENDA_LOCKED_LABEL)[]).filter(
    (f) => patch[f] !== undefined && patch[f] !== locked[f] && patch[f] !== campaign[f],
  );
  if (!fields.length) return;
  throw new CaptacaoError(
    409,
    "CAMPAIGN_LOCKED_FIELDS",
    `Agenda de campanha: não é possível alterar ${fields.map((f) => AGENDA_LOCKED_LABEL[f]).join(", ")} (são os da campanha)`,
    Object.fromEntries(fields.map((f) => [f, "Travado: agenda vinculada a uma campanha"])),
    { lockedFields: fields },
  );
}

/** Patch mesclado com a agenda atual (campo ausente no patch = mantém o atual). */
function finalAgendaState(locked: CaptacaoAgenda, patch: AgendaUpdate): AgendaFinalState {
  const pick = <K extends keyof AgendaUpdate & keyof CaptacaoAgenda>(key: K) =>
    (patch[key] !== undefined ? patch[key] : locked[key]) as CaptacaoAgenda[K];
  return {
    status: pick("status"),
    publishedQuestionnaireId: locked.publishedQuestionnaireId,
    minAge: pick("minAge"),
    maxAge: pick("maxAge"),
    acceptsMinors: pick("acceptsMinors"),
    ...finalPolicy({ donorEmailMode: pick("donorEmailMode") as DonorEmailMode, confirmationMode: pick("confirmationMode") as ConfirmationMode }),
  };
}

/** Política final (patch sobre o atual), com OFF + EMAIL_CONFIRM normalizado para NOTIFY_ONLY. */
function finalPolicy(a: { donorEmailMode?: DonorEmailMode; confirmationMode?: ConfirmationMode }): DeliveryPolicy {
  return normalizeDeliveryPolicy({
    donorEmailMode: a.donorEmailMode ?? DEFAULT_DELIVERY_POLICY.donorEmailMode,
    confirmationMode: a.confirmationMode ?? DEFAULT_DELIVERY_POLICY.confirmationMode,
  });
}

const HAS_APPOINTMENTS = () =>
  new CaptacaoError(409, "HAS_APPOINTMENTS", "A agenda tem agendamentos; inative-a em vez de excluir");
/** Agenda legada sem agendamento mas com prova de consentimento (captacao_consent_versions, FK RESTRICT). */
const HAS_CONSENT_PROOF = () =>
  new CaptacaoError(409, "HAS_CONSENT_PROOF", "A agenda tem prova de consentimento guardada; inative-a em vez de excluir");
const AGENDA_EM_CONVOCACAO = () =>
  new CaptacaoError(409, "AGENDA_EM_CONVOCACAO", "A agenda está ligada a convocações de doadores por WhatsApp; inative-a em vez de excluir");

export async function deleteAgenda(id: number) {
  await requireAgenda(id);
  if ((await CaptacaoAgendaModel.countAppointments(id)) > 0) throw HAS_APPOINTMENTS();
  try {
    await CaptacaoAgendaModel.delete(id);
  } catch (err) {
    // sem agendamentos (checado acima): o que barra é a convocação por WhatsApp / configuração automática (FK RESTRICT), a prova de
    // consentimento legada ou um agendamento criado agora. Qual FK foi violada é decidido pela contagem (o nome da constraint não é
    // confiável entre driver/adapter).
    if (prismaCode(err) === "P2003") {
      if ((await CaptacaoAgendaModel.countAppointments(id)) > 0) throw HAS_APPOINTMENTS();
      throw (await CaptacaoAgendaModel.countConvocacaoRefs(id)) > 0 ? AGENDA_EM_CONVOCACAO() : HAS_CONSENT_PROOF();
    }
    if (prismaCode(err) === "P2025") throw notFound(AGENDA_NOT_FOUND);
    throw err;
  }
  invalidateAvailability(id);
}

/**
 * Executa `fn` com a agenda travada (FOR UPDATE); agenda inexistente => 404. Com `withConsent`, trava ANTES o
 * head do consentimento global (FOR SHARE: ordem head -> agenda, a mesma do POST de agendamento e do PUT global)
 * e entrega o global vigente a `fn`: ativar agenda/publicar questionário nunca corre contra um global que está
 * sendo esvaziado.
 */
async function withLockedAgenda<T>(
  id: number,
  fn: (tx: Prisma.TransactionClient, consent: GlobalConsent) => Promise<T>,
  opts: { withConsent?: boolean } = {},
): Promise<T> {
  return db().$transaction(async (tx) => {
    const head = opts.withConsent ? await CaptacaoGlobalConsentModel.lockShared(tx) : null;
    if (!(await CaptacaoAgendaModel.lockForUpdate(tx, id))) throw notFound(AGENDA_NOT_FOUND);
    return fn(tx, head ? await resolveGlobalConsent(tx, head) : EMPTY_GLOBAL_CONSENT);
  });
}


export async function replaceRegras(id: number, body: unknown) {
  const { regras } = parseOrThrow(AgendaRegrasPutSchema, body);
  await withLockedAgenda(id, (tx) => CaptacaoAgendaModel.replaceRegras(tx, id, regras));
  invalidateAvailability(id);
  return getAgenda(id);
}

export async function replaceBloqueios(id: number, body: unknown) {
  const { bloqueios } = parseOrThrow(BloqueiosPutSchema, body);
  await withLockedAgenda(id, (tx) => CaptacaoAgendaModel.replaceBloqueios(tx, id, bloqueios));
  invalidateAvailability(id);
  return getAgenda(id);
}

/** Preview (qualquer status de agenda) com ocupação; sem from/to, os próximos 14 dias. */
export async function previewAgenda(id: number, query: { from?: string; to?: string }, now: Date) {
  const agenda = await requireAgenda(id);
  const from = query.from ?? toLocal(now, agenda.timezone).date;
  const to = query.to ?? addDays(from, DEFAULT_PREVIEW_DAYS - 1);
  const range = parseOrThrow(AvailabilityQuerySchema, { from, to });
  const bookings = await CaptacaoAgendamentoModel.activeInRange(id, range.from, range.to, now);
  return {
    timezone: agenda.timezone,
    from: range.from,
    to: range.to,
    days: computeAvailability(scheduleInput(agenda, bookings, now), range.from, range.to),
  };
}

// ─── Questionário ───────────────────────────────────────────────────────────

export async function getQuestionnaire(id: number) {
  const agenda = await requireAgenda(id);
  const [draft, published, versions] = await Promise.all([
    CaptacaoQuestionarioModel.findDraft(id),
    agenda.publishedQuestionnaireId ? CaptacaoQuestionarioModel.findById(agenda.publishedQuestionnaireId) : null,
    CaptacaoQuestionarioModel.listVersions(id),
  ]);
  return { draft: toQuestionarioDto(draft), published: toQuestionarioDto(published), versions };
}

/** Marcador "terá questionário publicado" para conferir os textos exigidos antes de publicar. */
const PUBLISHING = 0;

const QUESTIONNAIRE_CONFLICT = () =>
  new CaptacaoError(409, "QUESTIONNAIRE_CONFLICT", "O questionário foi alterado por outra pessoa; recarregue");

export async function saveDraftQuestionnaire(id: number, body: unknown) {
  const input = parseOrThrow(QuestionarioInputSchema, body);
  try {
    const draftId = await withLockedAgenda(id, (tx) => CaptacaoQuestionarioModel.saveDraft(tx, id, input));
    return toQuestionarioDto(await CaptacaoQuestionarioModel.findById(draftId));
  } catch (err) {
    if (prismaCode(err) === "P2002") throw QUESTIONNAIRE_CONFLICT();
    throw err;
  }
}

/**
 * Publica o rascunho como nova versão imutável; a anterior é arquivada. Agenda ACTIVE sem texto de
 * consentimento de dados de saúde GLOBAL não pode publicar (o público passaria a exigir um aceite sem texto).
 */
export async function publishQuestionnaire(id: number, now: Date) {
  try {
    const publishedId = await withLockedAgenda(
      id,
      async (tx, consent) => {
        const locked = await CaptacaoAgendaModel.findById(id, tx);
        if (!locked) throw notFound(AGENDA_NOT_FOUND);
        const missing = consentTextErrors({
          status: locked.status,
          healthConsentText: consent.healthConsentText,
          guardianConsentText: consent.guardianConsentText,
          ...agendaAgePolicy(locked),
          publishedQuestionnaireId: PUBLISHING,
        });
        if (missing.healthConsentText) throw validationError({ healthConsentText: missing.healthConsentText });
        const draft = await CaptacaoQuestionarioModel.findDraft(id, tx);
        if (!draft) throw new CaptacaoError(409, "NO_DRAFT", "Não há rascunho para publicar");
        await CaptacaoQuestionarioModel.promoteDraft(tx, id, draft.id, now);
        return draft.id;
      },
      { withConsent: true },
    );
    invalidateAvailability(id);
    return toQuestionarioDto(await CaptacaoQuestionarioModel.findById(publishedId));
  } catch (err) {
    if (prismaCode(err) === "P2002") throw QUESTIONNAIRE_CONFLICT();
    return mapPendingConsentMigration(err);
  }
}

// ─── Agendamentos ───────────────────────────────────────────────────────────

/** Quem acessa/age (id do operador do barramento; null se desconhecido) e quando. */
export type Actor = { userId: number | null; now: Date; level?: CaptacaoLevel };

/** Nível atendimento: só o dia de hoje e só check-in (AGENDADO -> COMPARECEU|FALTOU). Gestão (ou ausente no service) é livre. */
const isAttendanceOnly = (actor: Actor) => actor.level === "atendimento";

export async function listAppointments(agendaId: number, query: unknown, actor: Actor) {
  const q = parseOrThrow(AdminAppointmentsQuerySchema, query);
  await requireAgenda(agendaId);
  const { items, total } = await CaptacaoAgendamentoModel.list(agendaId, q);
  await audit("LIST_APPOINTMENTS", actor.userId, actor.now, [{ agendaId }]);
  return { items: items.map(toAppointmentListDto), total, page: q.page, limit: q.limit };
}

/**
 * Classifica o texto de busca do operador: CPF (11 dígitos, com ou sem máscara), e-mail ou nome. CPF/e-mail
 * casam pela personKey (HMAC, mesmo hasher do agendamento) e pelo valor exato, como a busca por titular.
 */
function classifySearch(q: string): DaySearch {
  if (/^[\d.\-\s]+$/.test(q) && onlyDigits(q).length === 11) {
    const cpf = onlyDigits(q);
    return { cpf, personKey: requireCaptacaoHasher().personKey({ cpf, email: "" }) };
  }
  const email = EmailSchema.safeParse(q);
  if (email.success) return { email: email.data, personKey: requireCaptacaoHasher().personKey({ email: email.data }) };
  return { name: q };
}

type DayFilters = { date?: string; unitId?: number; serviceId?: number; status?: string; page?: number; limit?: number };

async function runDayList(f: DayFilters, search: DaySearch | undefined, actor: Actor) {
  const today = toLocal(actor.now, DAY_APPOINTMENTS_DEFAULT_TZ).date;
  if (isAttendanceOnly(actor) && f.date !== undefined && f.date !== today) {
    throw new CaptacaoError(403, "ATTENDANCE_DAY_ONLY", "O perfil de atendimento só acessa os agendamentos de hoje");
  }
  const date = f.date ?? today;
  const page = f.page ?? 1;
  const limit = f.limit ?? 20;
  const { items, total } = await CaptacaoAgendamentoModel.listByDay({ ...f, date, search, page, limit });
  // Qualquer busca (nome, CPF ou e-mail) é busca por titular (PERSON_SEARCH); o termo nunca é gravado, só ids de agenda.
  const action = search ? "PERSON_SEARCH" : "LIST_APPOINTMENTS";
  const agendaIds = [...new Set(items.map((r) => r.agendaId))];
  await audit(action, actor.userId, actor.now, agendaIds.length ? agendaIds.map((agendaId) => ({ agendaId })) : [{}]);
  return {
    items: items.map(toDayItemDto),
    total,
    page,
    limit,
  };
}

/**
 * "Agendados do dia" (GET): agendamentos de todas as agendas num dia (padrão: hoje em America/Sao_Paulo),
 * por horário, só com filtros não sensíveis. CPF mascarado na lista.
 */
export async function listDayAppointments(query: unknown, actor: Actor) {
  const q = parseOrThrow(AdminDayAppointmentsQuerySchema, query);
  return runDayList(q, undefined, actor);
}

/**
 * "Agendados do dia" com busca (POST, termo no CORPO): nome (mín. 3 caracteres), CPF ou e-mail do titular.
 * O termo nunca é logado nem auditado.
 */
export async function searchDayAppointments(body: unknown, actor: Actor) {
  const { q, ...filters } = parseOrThrow(AdminDayAppointmentsSearchSchema, body);
  const search = classifySearch(q);
  if ("name" in search && search.name.length < DAY_SEARCH_NAME_MIN) {
    throw validationError({ q: `Informe ao menos ${DAY_SEARCH_NAME_MIN} caracteres` });
  }
  return runDayList(filters, search, actor);
}

/** Defesa em profundidade: calendário e campanhas são só da gestão mesmo que a allowlist de rotas mude. */
export function assertManagement(actor: Actor) {
  if (isAttendanceOnly(actor)) throw new CaptacaoError(403, "MANAGEMENT_ONLY", "Recurso restrito ao perfil de gestão");
}

/**
 * Calendário, resumo (só Gestão; a rota não está na allowlist do atendimento): contagem por dia e status mostrado,
 * dias sem agendamento omitidos. Só agregados; auditoria LIST_APPOINTMENTS só com ids (sem agenda no resumo: `[{}]`).
 */
export async function calendarSummary(query: unknown, actor: Actor): Promise<AdminCalendarSummaryResponse> {
  assertManagement(actor);
  const q = parseOrThrow(AdminCalendarSummaryQuerySchema, query);
  const { byStatus, expiredPending } = await CaptacaoAgendamentoModel.calendarCounts(q as CalendarFilter, actor.now);
  const days = new Map<string, AdminCalendarSummaryDay["counts"]>();
  const bump = (date: string, status: keyof AdminCalendarSummaryDay["counts"], n: number) => {
    const counts = days.get(date) ?? {};
    counts[status] = (counts[status] ?? 0) + n;
    days.set(date, counts);
  };
  for (const g of byStatus) bump(toDateKey(g.slotDate), g.status as keyof AdminCalendarSummaryDay["counts"], g._count._all);
  // Pendente vencido (ainda não varrido) é mostrado como EXPIRADO, igual à lista do dia.
  for (const g of expiredPending) {
    const date = toDateKey(g.slotDate);
    bump(date, "PENDENTE_CONFIRMACAO", -g._count._all);
    bump(date, "EXPIRADO", g._count._all);
  }
  const result = [...days.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([date, raw]): AdminCalendarSummaryDay => {
      const counts = Object.fromEntries(Object.entries(raw).filter(([, n]) => n > 0)) as AdminCalendarSummaryDay["counts"];
      return { date, total: Object.values(counts).reduce((s, n) => s + n, 0), counts };
    })
    .filter((d) => d.total > 0);
  await audit("LIST_APPOINTMENTS", actor.userId, actor.now, [{}]);
  return { from: q.from, to: q.to, days: result };
}

/**
 * Calendário, itens (só Gestão): mesmos campos da lista do dia, por horário, no máximo CALENDAR_ITEMS_MAX;
 * `truncated` quando houver mais. Auditoria só com ids de agenda.
 */
export async function calendarItems(query: unknown, actor: Actor): Promise<AdminCalendarItemsResponse> {
  assertManagement(actor);
  const q = parseOrThrow(AdminCalendarItemsQuerySchema, query);
  const rows = await CaptacaoAgendamentoModel.listRange(q as CalendarFilter & { status?: string }, CALENDAR_ITEMS_MAX + 1);
  const truncated = rows.length > CALENDAR_ITEMS_MAX;
  const items = (truncated ? rows.slice(0, CALENDAR_ITEMS_MAX) : rows).map(toDayItemDto);
  const agendaIds = [...new Set(items.map((i) => i.agendaId))];
  await audit("LIST_APPOINTMENTS", actor.userId, actor.now, agendaIds.length ? agendaIds.map((agendaId) => ({ agendaId })) : [{}]);
  return { from: q.from, to: q.to, items, truncated };
}

/** Detalhe com respostas. Auditoria de acesso a dado sensível: só ids (log e trilha persistente). */
export async function getAppointment(id: number, actor: Actor) {
  const row = await CaptacaoAgendamentoModel.findDetail(id);
  if (!row) throw notFound(APPOINTMENT_NOT_FOUND);
  const sameIpActive = row.ipHash
    ? await CaptacaoAgendamentoModel.countActiveFutureByIpHash(row.agendaId, row.ipHash, actor.now, id)
    : 0;
  await audit("VIEW_APPOINTMENT", actor.userId, actor.now, [{ agendaId: row.agendaId, agendamentoId: id }]);
  console.info(`[captacao] acesso ao agendamento id=${id} por user=${actor.userId ?? "?"}`);
  return toAppointmentDetailDto(row, sameIpActive);
}

export async function cancelAppointmentByAdmin(id: number, actor: Actor) {
  const outcome = await cancelAppointment(id, actor.now);
  if (outcome === "not_found") throw notFound(APPOINTMENT_NOT_FOUND);
  if (outcome === "not_cancellable") {
    throw new CaptacaoError(409, "NOT_CANCELLABLE", "Agendamento com presença registrada não pode ser cancelado");
  }
  if (outcome === "cancelled") await audit("CANCEL_APPOINTMENT", actor.userId, actor.now, [{ agendamentoId: id }]);
  return { id, status: "CANCELADO" as const, alreadyCancelled: outcome === "already" };
}

/**
 * Abuso: cancela em lote os agendamentos AGENDADO futuros da mesma agenda vindos do mesmo ipHash do
 * agendamento `id` (inclusive ele). O ipHash nunca sai da API. Cada cancelamento é auditado.
 */
export async function cancelSameIpByAdmin(id: number, actor: Actor) {
  const row = await CaptacaoAgendamentoModel.findById(id);
  if (!row) throw notFound(APPOINTMENT_NOT_FOUND);
  if (!row.ipHash) return { cancelled: 0, ids: [] as number[] };
  const ids = await CaptacaoAgendamentoModel.activeFutureByIpHash(row.agendaId, row.ipHash, actor.now, BULK_CANCEL_MAX);
  const cancelled: number[] = [];
  for (const target of ids) {
    if ((await cancelAppointment(target, actor.now)) === "cancelled") cancelled.push(target);
  }
  await audit(
    "BULK_CANCEL_BY_IP",
    actor.userId,
    actor.now,
    cancelled.map((agendamentoId) => ({ agendaId: row.agendaId, agendamentoId })),
  );
  return { cancelled: cancelled.length, ids: cancelled };
}

/**
 * Registro de presença. Gestão: AGENDADO/COMPARECEU/FALTOU -> COMPARECEU|FALTOU (corrige qualquer data).
 * Atendimento: só AGENDADO -> COMPARECEU|FALTOU e só no dia do horário (fuso da agenda; senão 409
 * OUTSIDE_ATTENDANCE_DAY). Cancelado, pendente de confirmação e expirado não recebem presença.
 * Atualização e auditoria (com agendaId) na MESMA transação.
 */
export async function setAttendance(id: number, body: unknown, actor: Actor) {
  const { status } = parseOrThrow(AppointmentStatusPatchSchema, body);
  const row = await CaptacaoAgendamentoModel.findByIdWithAgenda(id);
  if (!row) throw notFound(APPOINTMENT_NOT_FOUND);
  const attendanceOnly = isAttendanceOnly(actor);
  if (attendanceOnly && toDateKey(row.slotDate) !== toLocal(actor.now, row.agenda.timezone).date) {
    throw new CaptacaoError(409, "OUTSIDE_ATTENDANCE_DAY", "O perfil de atendimento só registra presença no dia do agendamento");
  }
  const from = attendanceOnly ? ["AGENDADO"] : ["AGENDADO", "COMPARECEU", "FALTOU"];
  const outcome = await db().$transaction(async (tx) => {
    const ok = await CaptacaoAgendamentoModel.updateStatusFrom(id, from, status, tx);
    if (!ok) return null;
    // Check-in: a senha nasce na MESMA transação do status (se a senha falhar, o check-in não é gravado).
    const issued = status === "COMPARECEU" ? await issueCheckInTicket(id, row.agenda, tx) : null;
    await audit(
      "SET_ATTENDANCE",
      actor.userId,
      actor.now,
      // Auditoria só com ids (nunca nome): o id da senha liga o check-in ao ticket.
      [{ agendaId: row.agendaId, agendamentoId: id, ...(issued ? { details: { ticketId: issued.ticket.id } } : {}) }],
      tx,
    );
    return { issued };
  }, { timeout: 10_000 });
  if (!outcome) {
    throw new CaptacaoError(409, "INVALID_TRANSITION", "Só agendamento confirmado pode receber presença");
  }
  // Presença muda a ocupação: FALTOU libera a vaga; COMPARECEU segue ocupando (SLOT_OCCUPYING_STATUSES).
  invalidateAvailability(row.agendaId);
  const { issued } = outcome;
  if (issued?.afterCommit) await issued.afterCommit();
  return { id, status, ...(issued ? { ticket: issued.ticket } : {}) };
}

/**
 * Senha do check-in (dentro da transação). Idempotente: se o agendamento já tem `ticketId` (ex.: gestão
 * COMPARECEU -> FALTOU -> COMPARECEU) devolve a existente sem criar outra. O UPDATE de status acabou de travar a
 * linha, então a leitura do vínculo aqui já enxerga o commit de um check-in concorrente.
 * Serviço da agenda inexistente/inativo => 409 TICKET_SERVICE_UNAVAILABLE (a transação desfaz o check-in).
 */
async function issueCheckInTicket(
  id: number,
  agenda: { unitId: number; serviceId: number },
  tx: Tx,
): Promise<{ ticket: AttendanceTicket; afterCommit?: () => Promise<void> }> {
  const link = await CaptacaoAgendamentoModel.findTicketLink(id, tx);
  if (link?.ticketId) {
    const existing = await chamada.findIssuedTicket(link.ticketId, tx);
    if (existing) return { ticket: existing };
    // Vínculo órfão (senha apagada): emite uma nova abaixo e regrava o vínculo.
  }
  if (!(await chamada.isServiceActive(agenda.serviceId, tx))) {
    throw new CaptacaoError(409, "TICKET_SERVICE_UNAVAILABLE", "O serviço da agenda está inexistente ou inativo; a senha não pode ser emitida");
  }
  const issued = await chamada.issueScheduledTicket(
    { serviceId: agenda.serviceId, unitId: agenda.unitId, customerName: link?.donorName ?? null },
    tx,
  );
  await CaptacaoAgendamentoModel.setTicketId(id, issued.ticket.id, tx);
  return issued;
}

/**
 * Busca por titular em todas as agendas (atender pedido de acesso/eliminação). CPF/e-mail chegam no
 * CORPO (nunca na URL, que vai para o log); o filtro principal é a personKey (HMAC, mesmo hasher do
 * agendamento). Auditoria PERSON_SEARCH sem o termo buscado. Inclui o cadastro de doador (só metadados, sem dado
 * pessoal) dos pares CPF + e-mail dos agendamentos encontrados.
 */
export async function searchByPerson(body: unknown, actor: Actor) {
  const input = parseOrThrow(PersonSearchSchema, body);
  const hasher = requireCaptacaoHasher();
  const personKeys = input.cpf
    ? [hasher.personKey({ cpf: input.cpf, email: "" })]
    : [hasher.personKey({ email: input.email! })];
  const rows = await CaptacaoAgendamentoModel.searchByPerson(
    { personKeys, donorCpf: input.cpf, donorEmail: input.email },
    LIMITS.personSearchMax,
  );
  await audit(
    "PERSON_SEARCH",
    actor.userId,
    actor.now,
    rows.length ? rows.map((r) => ({ agendaId: r.agendaId, agendamentoId: r.id })) : [{}],
  );
  const pairs = new Map(rows.filter((r) => r.donorCpf && r.donorEmail).map((r) => [`${r.donorCpf}:${r.donorEmail}`, r] as const));
  const donorProfiles = (
    await Promise.all([...pairs.values()].map((r) => findProfileMeta({ cpf: r.donorCpf!, email: r.donorEmail! })))
  ).filter((p) => p !== null);
  return {
    items: rows.map((r) => ({ ...toAppointmentListDto(r), agenda: { slug: r.agenda.slug, name: r.agenda.name } })),
    donorProfiles,
    limit: LIMITS.personSearchMax,
  };
}

/** Cadastro de doador pelo par CPF + e-mail (corpo, nunca URL): só metadados. Auditoria PERSON_SEARCH sem o termo. */
export async function searchDonorProfile(body: unknown, actor: Actor) {
  const input = parseOrThrow(DonorProfileLookupSchema, body) as DonorProfileLookupInput;
  const profile = await findProfileMeta(input);
  await audit("PERSON_SEARCH", actor.userId, actor.now, [{ details: { donorProfile: true } }]);
  return { profile };
}

/** Exclusão do cadastro de doador pelo admin (direito de eliminação). Auditoria DONOR_PROFILE_ERASE (by: ADMIN). */
export async function eraseDonorProfile(body: unknown, actor: Actor) {
  const input = parseOrThrow(DonorProfileLookupSchema, body) as DonorProfileLookupInput;
  const erased = await db().$transaction((tx) => eraseProfile(tx, input.cpf, input.email, { by: "ADMIN", userId: actor.userId }, actor.now));
  return { erased };
}

/**
 * Anonimização manual (direito de eliminação). Agendamento futuro ainda ativo precisa ser cancelado
 * antes (senão a vaga ficaria presa a um registro sem titular). Apaga também o cadastro de doador do par CPF + e-mail.
 * Idempotente. Auditoria só com ids.
 */
export async function anonymizeAppointment(id: number, actor: Actor) {
  const { now, userId } = actor;
  const row = await CaptacaoAgendamentoModel.findById(id);
  if (!row) throw notFound(APPOINTMENT_NOT_FOUND);
  if (holdsSlot(row, now) && row.slotStart.getTime() > now.getTime()) {
    throw new CaptacaoError(409, "CANCEL_FIRST", "Cancele o agendamento antes de anonimizar");
  }
  // Eliminação do titular inclui o cadastro de doador do par CPF + e-mail (antes de o agendamento perder os dados).
  await db().$transaction((tx) => eraseProfileOfAppointment(tx, row, { by: "ADMIN", userId }, now));
  const { anonymizedNow } = await anonymizeAppointmentNow(id, now);
  if (anonymizedNow) await audit("ANONYMIZE_APPOINTMENT", userId, now, [{ agendaId: row.agendaId, agendamentoId: id }]);
  console.info(`[captacao] agendamento id=${id} anonimizado por user=${userId ?? "?"}`);
  return { id, anonymized: true as const, alreadyAnonymized: !anonymizedNow };
}

// ─── E-mails ────────────────────────────────────────────────────────────────

/** Reenvio manual: só FAILED com conteúdo ainda guardado (antes da retenção) volta para PENDING. */
export async function resendEmail(id: number, actor: Actor) {
  const { now } = actor;
  if (!isMailerEnabled()) {
    throw new CaptacaoError(503, "MAILER_DISABLED", "Envio de e-mail não configurado (SMTP)");
  }
  if (await CaptacaoEmailOutboxModel.requeueFailed(id, now)) {
    const email = await CaptacaoEmailOutboxModel.findById(id);
    await audit("RESEND_EMAIL", actor.userId, now, [{ agendamentoId: email?.agendamentoId ?? null }]);
    notifyEmailQueued(id);
    return { id, status: "PENDING" as const };
  }
  const row = await CaptacaoEmailOutboxModel.findById(id);
  if (!row) throw notFound("E-mail não encontrado");
  if (row.status !== "FAILED") {
    throw new CaptacaoError(409, "INVALID_TRANSITION", "Só e-mails com falha podem ser reenviados");
  }
  // Agenda sem e-mail do doador (OPTIONAL não informado ou OFF): não há destinatário (anonimizado é outro caso).
  if (row.agendamento && !row.agendamento.donorEmail && !row.agendamento.anonymizedAt) {
    throw new CaptacaoError(409, "NO_DONOR_EMAIL", "Este agendamento não tem e-mail do doador; não há para onde reenviar");
  }
  throw new CaptacaoError(409, "EMAIL_CONTENT_EXPIRED", "O conteúdo deste e-mail já foi apagado e não pode ser reenviado");
}
