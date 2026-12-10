/**
 * Convite das campanhas FECHADAS (audienceKind FECHADO_PARCEIRO): link para o parceiro, link curto, troca ("Gerar novo
 * link"), envio por e-mail e a página pública do convite. Regras puras: domain/captacaoConvite.ts.
 *
 * DECISÃO DE DESENHO (o gestor precisa VER o link sempre, mas o token não pode ser guardado):
 * - O token é DERIVADO, não armazenado: HMAC-SHA256(CAPTACAO_PEPPER, "invite:<campanha>:<invite_rotated_at em ms>"), 256 bits
 *   em base64url (CaptacaoHasher.inviteToken). O GET do admin o recomputa a cada leitura: copiar de novo não grava nada.
 * - A validação PÚBLICA (página, disponibilidade, POST) RECALCULA o token esperado com o pepper atual e compara em tempo constante
 *   (inviteTokenValid): o hash do banco não é a fonte de verdade. Trocar o pepper INVALIDA os convites emitidos (token antigo não
 *   bate) e os links curtos (o lookup compara com invite_token_hash, gravado com o pepper antigo => 404) até o gestor abrir o
 *   convite de novo, o que regrava o hash e mostra o link novo.
 * - O banco guarda o sha256 do token (invite_token_hash) só para o link curto e como marca de "convite criado", e o código curto.
 *   Dump do banco = sem token (falta o pepper); vazar o hash não devolve o token (sha256 de 256 bits aleatórios).
 * - "Gerar novo link" avança invite_rotated_at (estritamente crescente) => outro token, outro hash, outro código curto; o link
 *   antigo passa a cair em REPLACED. Os e-mails de convite que ainda não saíram perdem corpo/assunto/destinatário (clearInvites).
 * - Sem enumeração: slug inexistente, token errado/mal formado, campanha aberta ou sem convite => a MESMA resposta (REPLACED),
 *   depois do mesmo cálculo. Só quem tem o token vigente distingue CLOSED (campanha fora do ar/da janela) de OK.
 * - Código curto: vale enquanto o convite vale (mesma regra de CLOSED da página: fim do período/janela de inscrição não apagam o
 *   código, mas a página que ele abre responde CLOSED, sem agendas). Decisão: não expirar o código por data separada, para o
 *   convite e o link curto nunca divergirem.
 * - Auditoria só com ids (campanha, parceiro): nunca token, hash, código curto nem e-mail. Criação do convite no primeiro acesso
 *   (CREATE_CAMPAIGN_INVITE), troca (ROTATE_CAMPAIGN_INVITE) e envio (SEND_CAMPAIGN_INVITE).
 * - E-mail do convite: o corpo (com o token) e o destinatário ficam no outbox só até o envio. O que não saiu é limpo ao trocar o
 *   link ou mudar o público e, no mais tardar, após CAMPAIGN_INVITE_TTL_HOURS (varredura da retenção). O e-mail enviado (SENT)
 *   fica sem corpo; o destinatário SENT sai com a limpeza geral por idade. Cópia na caixa de entrada do parceiro está fora do nosso controle.
 * - O envio de e-mail respeita o orçamento existente (captacao_email_quota, teto por destinatário/24 h).
 */
import { db } from "../../../platform/db/prisma.ts";
import { isMailerEnabled } from "../../../platform/mail/mailer.ts";
import { CaptacaoCampanhaModel, type CampanhaRow } from "../infra/CaptacaoCampanha.ts";
import { CaptacaoEmailOutboxModel } from "../infra/CaptacaoEmailOutbox.ts";
import { CaptacaoParceiroModel } from "../infra/CaptacaoParceiro.ts";
import { notifyEmailQueued } from "../infra/emailWorker.ts";
import { renderCampaignInvite } from "../infra/emailTemplates.ts";
import { generateShortCode, hashToken, isWellFormedShortCode, requireCaptacaoHasher, inviteTokenMatches, inviteTokenValid, type CaptacaoHasher } from "../infra/captacaoToken.ts";
import { agendaAgePolicy, effectiveAgeRange, hasAgePolicy } from "../domain/captacao.ts";
import { campaignBlocksOffer } from "../domain/captacaoCampanha.ts";
import {
  inviteRotationMs,
  inviteShortUrl,
  inviteUrl,
  isClosedAudience,
  nextInviteRotation,
  type CampaignInviteDto,
  type PublicInviteCampaign,
  type PublicInviteResponse,
} from "../domain/captacaoConvite.ts";
import { audit } from "./captacaoAudit.ts";
import { offeredAgendasOfCampaign, toPublicAgendaListItems } from "./captacaoBooking.ts";
import { publicOrigin } from "./captacaoConfig.ts";
import { reserveEmailBudget } from "./captacaoEmailQueue.ts";
import { CaptacaoError, notFound, prismaCode, validationError } from "./captacaoErrors.ts";
import { assertManagement, type Actor } from "./captacaoAgendaAdmin.ts";
import { toDateKey, toLocal } from "./captacaoSlots.ts";

const CAMPAIGN_NOT_FOUND = "Campanha não encontrada";
const SLUG_PARAM_RE = /^[a-z0-9-]{1,80}$/;
/** Tentativas de achar um código curto livre (40 bits: colisão é rara; o UNIQUE do banco é a garantia). */
const SHORT_CODE_ATTEMPTS = 5;

const NOT_CLOSED = () =>
  new CaptacaoError(409, "CAMPAIGN_NOT_CLOSED", "Só campanha de público fechado tem link de convite");
const MAILER_UNAVAILABLE = () => new CaptacaoError(503, "MAILER_DISABLED", "Envio de e-mail indisponível no momento");
const LINKS_UNAVAILABLE = () => new CaptacaoError(503, "SERVICE_UNAVAILABLE", "Links públicos não configurados (CAPTACAO_PUBLIC_BASE_URL)");
const EMAIL_RECIPIENT_LIMIT = () =>
  new CaptacaoError(429, "EMAIL_RECIPIENT_LIMIT", "Limite de e-mails para este endereço atingido hoje; tente amanhã");

const rotationMs = inviteRotationMs;

/** Motivo (lastError) do convite no outbox descartado porque o link foi trocado. */
const INVITE_REPLACED = "INVITE_REPLACED";

const REPLACED = { state: "REPLACED" } as const;
const CLOSED = { state: "CLOSED" } as const;

// ─── Admin ──────────────────────────────────────────────────────────────────

async function requireClosedCampaign(id: number): Promise<CampanhaRow> {
  const campaign = await CaptacaoCampanhaModel.findById(id);
  if (!campaign) throw notFound(CAMPAIGN_NOT_FOUND);
  if (!isClosedAudience(campaign)) throw NOT_CLOSED();
  return campaign;
}

/** Roda `fn` (transação com a campanha travada) de novo se o código curto colidir (P2002). */
async function withShortCodeRetry<T>(fn: (shortCode: string) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(generateShortCode());
    } catch (err) {
      if (prismaCode(err) !== "P2002" || attempt >= SHORT_CODE_ATTEMPTS) throw err;
    }
  }
}

/**
 * Garante hash e código curto gravados para o token vigente (derivado). Idempotente: o primeiro acesso do gestor cria o
 * convite (e audita CREATE_CAMPAIGN_INVITE, só ids); depois só relê (ou regrava o hash se o pepper mudou, sem auditar: o convite
 * já existia). Nunca escreve o token.
 */
async function ensureInvite(campaign: CampanhaRow, hasher: CaptacaoHasher, actor: Actor): Promise<CampanhaRow> {
  const hash = hashToken(hasher.inviteToken(campaign.id, rotationMs(campaign)));
  if (campaign.inviteTokenHash === hash && campaign.inviteShortCode) return campaign;
  return withShortCodeRetry((fresh) =>
    db().$transaction(async (tx) => {
      if (!(await CaptacaoCampanhaModel.lockForUpdate(tx, campaign.id))) throw notFound(CAMPAIGN_NOT_FOUND);
      const locked = await CaptacaoCampanhaModel.findById(campaign.id, tx);
      if (!locked) throw notFound(CAMPAIGN_NOT_FOUND);
      if (!isClosedAudience(locked)) throw NOT_CLOSED();
      const lockedHash = hashToken(hasher.inviteToken(locked.id, rotationMs(locked)));
      if (locked.inviteTokenHash === lockedHash && locked.inviteShortCode) return locked;
      const saved = await CaptacaoCampanhaModel.setInvite(
        locked.id,
        { inviteTokenHash: lockedHash, ...(locked.inviteShortCode ? {} : { inviteShortCode: fresh }) },
        tx,
      );
      if (!locked.inviteTokenHash) await audit("CREATE_CAMPAIGN_INVITE", actor.userId, actor.now, [{ details: { campaignId: locked.id } }], tx);
      return saved;
    }),
  );
}

async function toInviteDto(campaign: CampanhaRow, hasher: CaptacaoHasher): Promise<CampaignInviteDto> {
  const partner = campaign.partnerId != null ? await CaptacaoParceiroModel.findById(campaign.partnerId) : null;
  const origin = publicOrigin();
  const token = hasher.inviteToken(campaign.id, rotationMs(campaign));
  return {
    enabled: true,
    url: origin ? inviteUrl(origin, campaign.slug, token) : null,
    shortUrl: origin && campaign.inviteShortCode ? inviteShortUrl(origin, campaign.inviteShortCode) : null,
    shortCode: campaign.inviteShortCode,
    rotatedAt: campaign.inviteRotatedAt ? campaign.inviteRotatedAt.toISOString() : null,
    partnerName: partner?.name ?? null,
    partnerEmailAvailable: Boolean(partner?.coordinatorEmail?.trim()),
  };
}

const DISABLED: CampaignInviteDto = {
  enabled: false,
  url: null,
  shortUrl: null,
  shortCode: null,
  rotatedAt: null,
  partnerName: null,
  partnerEmailAvailable: false,
};

/** GET /campanhas/:id/convite. Campanha não fechada => `enabled: false` (sem erro: o front só esconde o cartão). */
export async function getCampaignInvite(id: number, actor: Actor): Promise<CampaignInviteDto> {
  assertManagement(actor);
  const campaign = await CaptacaoCampanhaModel.findById(id);
  if (!campaign) throw notFound(CAMPAIGN_NOT_FOUND);
  if (!isClosedAudience(campaign)) return DISABLED;
  const hasher = requireCaptacaoHasher();
  return toInviteDto(await ensureInvite(campaign, hasher, actor), hasher);
}

/** POST /campanhas/:id/convite/novo: novo instante de troca => novo token e código curto; o anterior deixa de valer. */
export async function rotateCampaignInvite(id: number, actor: Actor): Promise<CampaignInviteDto> {
  assertManagement(actor);
  await requireClosedCampaign(id);
  const hasher = requireCaptacaoHasher();
  const saved = await withShortCodeRetry((fresh) =>
    db().$transaction(async (tx) => {
      if (!(await CaptacaoCampanhaModel.lockForUpdate(tx, id))) throw notFound(CAMPAIGN_NOT_FOUND);
      const locked = await CaptacaoCampanhaModel.findById(id, tx);
      if (!locked) throw notFound(CAMPAIGN_NOT_FOUND);
      if (!isClosedAudience(locked)) throw NOT_CLOSED();
      const rotatedAt = nextInviteRotation(actor.now, locked.inviteRotatedAt);
      const row = await CaptacaoCampanhaModel.setInvite(
        id,
        { inviteTokenHash: hashToken(hasher.inviteToken(id, rotatedAt.getTime())), inviteShortCode: fresh, inviteRotatedAt: rotatedAt },
        tx,
      );
      // O corpo dos e-mails ainda não enviados leva o token do link antigo: sai do outbox junto com a troca.
      await CaptacaoEmailOutboxModel.clearInvites(tx, id, actor.now, INVITE_REPLACED);
      await audit("ROTATE_CAMPAIGN_INVITE", actor.userId, actor.now, [{ details: { campaignId: id } }], tx);
      return row;
    }),
  );
  return toInviteDto(saved, hasher);
}

/**
 * POST /campanhas/:id/convite/enviar-email: enfileira o convite ao coordenador do parceiro. 400 por campo se o parceiro não
 * tem e-mail; 409 se a campanha é aberta; 503 sem SMTP ou sem origem pública; 429 se o destinatário estourou o teto do dia.
 */
export async function sendCampaignInviteEmail(id: number, actor: Actor): Promise<{ queued: true }> {
  assertManagement(actor);
  const campaign = await requireClosedCampaign(id);
  const partner = campaign.partnerId != null ? await CaptacaoParceiroModel.findById(campaign.partnerId) : null;
  const to = partner?.coordinatorEmail?.trim();
  if (!partner || !to) throw validationError({ partnerEmail: "O parceiro não tem e-mail do coordenador cadastrado" });
  const origin = publicOrigin();
  if (!origin) throw LINKS_UNAVAILABLE();
  if (!isMailerEnabled()) throw MAILER_UNAVAILABLE();
  const hasher = requireCaptacaoHasher();
  const row = await ensureInvite(campaign, hasher, actor);
  const token = hasher.inviteToken(row.id, rotationMs(row));

  const emailId = await db().$transaction(async (tx) => {
    if (await reserveEmailBudget(tx, to, {}, actor.now)) throw EMAIL_RECIPIENT_LIMIT();
    const email = await CaptacaoEmailOutboxModel.enqueueToRecipient(
      tx,
      to,
      "CAMPAIGN_INVITE",
      renderCampaignInvite({
        campaignName: row.name,
        inviteUrl: inviteUrl(origin, row.slug, token),
        shortUrl: row.inviteShortCode ? inviteShortUrl(origin, row.inviteShortCode) : null,
      }),
      undefined,
      row.id,
    );
    await audit("SEND_CAMPAIGN_INVITE", actor.userId, actor.now, [{ details: { campaignId: id, partnerId: partner.id } }], tx);
    return email.id;
  });
  notifyEmailQueued(emailId);
  return { queued: true };
}

// ─── Público ────────────────────────────────────────────────────────────────

type InviteCampaignRow = NonNullable<Awaited<ReturnType<typeof CaptacaoCampanhaModel.findForInviteBySlug>>>;

/** Whitelist do convite: nada de metas, coordenador do parceiro, orçamento, notas, ids ou código da campanha. */
function toPublicInviteCampaign(c: InviteCampaignRow): PublicInviteCampaign {
  const policy = agendaAgePolicy(c);
  const range = hasAgePolicy(policy) ? effectiveAgeRange(policy) : null;
  return {
    nome: c.name,
    slug: c.slug,
    tipoAcao: c.tipoAcao.nome,
    periodo: { startsOn: toDateKey(c.startsOn), endsOn: toDateKey(c.endsOn) },
    inscricaoAte: c.bookingClosesAt ? c.bookingClosesAt.toISOString() : null,
    faixaEtaria: range ? { min: range.min, max: range.max, acceptsMinors: policy.acceptsMinors } : null,
    textoPublico: c.publicText,
    orientacoes: c.preDonationGuidance,
    parceiro: c.partner ? { nome: c.partner.name, logoUrl: c.partner.logoUrl } : null,
  };
}

/** GET /convite/:slug?c=<token>. Ver "Sem enumeração" no cabeçalho. */
export async function getPublicInvite(slug: string, token: unknown, now: Date): Promise<PublicInviteResponse> {
  const campaign = SLUG_PARAM_RE.test(slug) ? await CaptacaoCampanhaModel.findForInviteBySlug(slug) : null;
  // A validação roda SEMPRE (inclusive sem campanha/token), para os caminhos "inexistente" e "inválido" custarem o mesmo.
  const matches = inviteTokenValid(requireCaptacaoHasher(), token, campaign);
  if (!campaign || !isClosedAudience(campaign) || !matches) return REPLACED;
  if (campaignBlocksOffer(campaign, toLocal(now, campaign.timezone).date, now)) return CLOSED;
  const agendas = await offeredAgendasOfCampaign(campaign.id, now);
  return { state: "OK", campaign: toPublicInviteCampaign(campaign), agendas: await toPublicAgendaListItems(agendas) };
}

/**
 * GET /convite-curto/:code -> { slug, token } (o front redireciona para /convite/<slug>?c=<token>). 404 genérico para
 * código inexistente/mal formado, campanha não fechada ou convite sem hash vigente (nunca entrega token que não funcionaria):
 * com o pepper trocado o hash guardado deixa de bater e o código curto responde 404 até o gestor reabrir o convite.
 */
export async function resolveInviteShortCode(code: string): Promise<{ slug: string; token: string }> {
  const hasher = requireCaptacaoHasher();
  const campaign = isWellFormedShortCode(code) ? await CaptacaoCampanhaModel.findForInviteByShortCode(code) : null;
  if (!campaign || !isClosedAudience(campaign)) throw notFound();
  const token = hasher.inviteToken(campaign.id, rotationMs(campaign));
  if (!inviteTokenMatches(token, campaign.inviteTokenHash)) throw notFound();
  return { slug: campaign.slug, token };
}
