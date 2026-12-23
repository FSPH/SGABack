/**
 * Regras de negócio das Campanhas da Captação (só gestão). A campanha é INTERNA: gera várias agendas (1:N) e as LIMITA
 * (período e status; shared/captacaoCampanha.ts + captacaoBooking/captacaoSlots). Nada da campanha é gravado no
 * agendamento: os indicadores são agregados por `agendaId`, sem dado pessoal.
 *
 * - Authz em duas camadas: o guard por nível da rota e `assertManagement` aqui (o atendimento nunca chega).
 * - ORDEM DE LOCK: consentimento global (FOR SHARE) -> campanha (FOR UPDATE; FOR SHARE no POST de agendamento) -> agenda.
 * - Mudar o período não pode deixar agendamento existente (AGENDADO/pendente no prazo) fora da janela: 409 com a contagem.
 *   Agendamentos já feitos nunca são apagados nem reescritos (pausar/cancelar/encerrar só fecha a oferta de novas vagas).
 * - Parceiro: local PARCEIRO ou público FECHADO_PARCEIRO exigem `partnerId` (invariante do estado final); com público ABERTO e local
 *   diferente de PARCEIRO o vínculo é zerado aqui. Vincular exige parceiro existente e ATIVO (o já vinculado é aceito inativo).
 * - Metas personalizadas (`customGoals`, lista completa, replace-all na mesma transação): ver captacaoCampanhaMetas.ts.
 * - Auditoria (só ids, mesma transação, fail-closed): CREATE/UPDATE/DELETE_CAMPAIGN, UPDATE_CAMPAIGN_GOALS, SET_CAMPAIGN_STATUS,
 *   GENERATE_CAMPAIGN_AGENDA. `UPDATE_CAMPAIGN` registra só os NOMES dos campos enviados, nunca valores.
 * - Convite da campanha fechada: ver captacaoConvite.ts (mudar o público zera o convite aqui).
 * - Depois do commit de mudança de período/status/público, o cache de disponibilidade das agendas vinculadas é invalidado.
 */
import { Prisma, type CaptacaoCampanha } from "@prisma/client";
import { db } from "../../../platform/db/prisma.ts";
import { CaptacaoAgendaModel, dateKeyToDb } from "../infra/CaptacaoAgenda.ts";
import { CaptacaoCampanhaModel, type CampaignCounts, type CampanhaRow } from "../infra/CaptacaoCampanha.ts";
import { CaptacaoEmailOutboxModel } from "../infra/CaptacaoEmailOutbox.ts";
import { CaptacaoParceiroModel } from "../infra/CaptacaoParceiro.ts";
import { CaptacaoTipoAcaoModel } from "../infra/CaptacaoTipoAcao.ts";
import { legacyActionTypeCode } from "../domain/captacaoTipoAcao.ts";
import {
  AgendaInputSchema,
  AgendaRegrasPutSchema,
  BloqueiosPutSchema,
  RequiredFieldsSchema,
  effectiveRequiredFields,
  type RequiredFields,
} from "../domain/captacao.ts";
import {
  CampaignInputSchema,
  CampaignListQuerySchema,
  CampaignStatusPatchSchema,
  CampaignUpdateSchema,
  campaignIndicators,
  campaignInvariantErrors,
  campaignKeepsPartner,
  canTransitionCampaign,
  effectiveCampaignStatus,
  type BloodType,
  type CampaignAgendaPrefill,
  type CampaignAudienceKind,
  type CampaignActionType,
  type CampaignDetail,
  type CampaignDto,
  type CampaignInvariantState,
  type CampaignListItem,
  type CampaignPartnerRef,
  type CampaignListResponse,
  type CampaignLocationType,
  type CampaignStatus,
  type CampaignUpdate,
} from "../domain/captacaoCampanha.ts";
import { nextInviteRotation } from "../domain/captacaoConvite.ts";
import { audit } from "./captacaoAudit.ts";
import { CaptacaoCampanhaMetaModel } from "../infra/CaptacaoCampanhaMeta.ts";
import { applyCustomGoals, goalsAskQuestions, loadGoalsView } from "./captacaoCampanhaMetas.ts";
import { invalidateAvailability } from "./captacaoAvailabilityCache.ts";
import {
  SLUG_TAKEN,
  assertManagement,
  assertNoLegacyConsentFields,
  assertServiceBelongsToUnit,
  createAgendaInTx,
  lockGlobalConsent,
  mapPendingConsentMigration,
  toAgendaDto,
  type Actor,
} from "./captacaoAgendaAdmin.ts";
import { CaptacaoError, notFound, parseOrThrow, prismaCode, validationError } from "./captacaoErrors.ts";
import { toDateKey, toLocal } from "./captacaoSlots.ts";

const CAMPAIGN_NOT_FOUND = "Campanha não encontrada";

// ─── DTOs ───────────────────────────────────────────────────────────────────

const money = (v: unknown): number | null => (v == null ? null : Number(v));
const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

/**
 * Linha da campanha; `partner`, `tipoAcao`, `unit` e `service` vêm do include do model (partner ausente = sem parceiro
 * carregado; unit/service ausentes = referência removida).
 */
type CampaignSource = CaptacaoCampanha & {
  partner?: CampaignPartnerRef | null;
  tipoAcao: { nome: string; descricao: string | null };
  unit?: { name: string } | null;
  service?: { name: string } | null;
};

/** JSON gravado -> RequiredFields; nulo ou lixo (fora do schema) vira null (= padrão da agenda), nunca quebra a leitura. */
function parseRequiredFields(raw: unknown): RequiredFields | null {
  if (raw == null) return null;
  const parsed = RequiredFieldsSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

const agePolicy = (c: { minAge: number | null; maxAge: number | null; acceptsMinors: boolean }) => ({
  minAge: c.minAge,
  maxAge: c.maxAge,
  acceptsMinors: c.acceptsMinors,
});

export function toCampaignDto(c: CampaignSource, now: Date): CampaignDto {
  return {
    id: c.id,
    name: c.name,
    slug: c.slug,
    campaignCode: c.campaignCode,
    actionType: c.actionType as CampaignActionType,
    actionTypeId: c.actionTypeId,
    actionTypeName: c.tipoAcao.nome,
    actionTypeDescription: c.tipoAcao.descricao,
    status: c.status as CampaignStatus,
    effectiveStatus: effectiveCampaignStatus(c.status, c.endsOn, toLocal(now, c.timezone).date),
    description: c.description,
    publicText: c.publicText,
    startsOn: toDateKey(c.startsOn),
    endsOn: toDateKey(c.endsOn),
    timezone: c.timezone,
    bookingOpensAt: iso(c.bookingOpensAt),
    bookingClosesAt: iso(c.bookingClosesAt),
    unitId: c.unitId,
    serviceId: c.serviceId,
    unitName: c.unit?.name ?? "Unidade removida",
    serviceName: c.service?.name ?? "Serviço removido",
    locationType: c.locationType as CampaignLocationType,
    addressLine: c.addressLine,
    addressNumber: c.addressNumber,
    addressComplement: c.addressComplement,
    district: c.district,
    city: c.city,
    state: c.state,
    zip: c.zip,
    locationNotes: c.locationNotes,
    goalDonors: c.goalDonors,
    goalBags: c.goalBags,
    goalAppointments: c.goalAppointments,
    goalFirstTimePct: c.goalFirstTimePct,
    goalByBloodType: (c.goalByBloodType as CampaignDto["goalByBloodType"]) ?? null,
    minAge: c.minAge,
    maxAge: c.maxAge,
    acceptsMinors: c.acceptsMinors,
    minWeightKg: c.minWeightKg,
    requiredFields: parseRequiredFields(c.requiredFields),
    priorityBloodTypes: (c.priorityBloodTypes ?? []) as BloodType[],
    audienceKind: c.audienceKind as CampaignAudienceKind,
    preDonationGuidance: c.preDonationGuidance,
    responsibleUserId: c.responsibleUserId,
    partnerId: c.partnerId,
    partner: c.partner ? { id: c.partner.id, name: c.partner.name, active: c.partner.active } : null,
    utmSource: c.utmSource,
    utmMedium: c.utmMedium,
    utmCampaign: c.utmCampaign,
    materialUrls: c.materialUrls ?? [],
    internalNotes: c.internalNotes,
    budgetPlanned: money(c.budgetPlanned),
    budgetActual: money(c.budgetActual),
    createdBy: c.createdBy,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  };
}

const EMPTY_COUNTS: CampaignCounts = { totalAgendas: 0, byStatus: {} };

const toListItem = (c: CampaignSource, counts: CampaignCounts | undefined, now: Date): CampaignListItem => ({
  ...toCampaignDto(c, now),
  indicators: campaignIndicators(c, counts ?? EMPTY_COUNTS),
});

/**
 * Sugestão derivada para o formulário de geração de agenda (nada disso é gravado na campanha). A descrição da agenda é
 * PÚBLICA: só o texto público da campanha entra (a `description` da campanha é interna e nunca vira sugestão).
 */
const toAgendaPrefill = (c: CaptacaoCampanha): CampaignAgendaPrefill => {
  const requiredFields = parseRequiredFields(c.requiredFields);
  return {
    slug: c.slug,
    name: c.name,
    description: c.publicText,
    instructions: c.preDonationGuidance,
    unitId: c.unitId,
    serviceId: c.serviceId,
    timezone: c.timezone,
    startsOn: toDateKey(c.startsOn),
    endsOn: toDateKey(c.endsOn),
    minAge: c.minAge,
    maxAge: c.maxAge,
    acceptsMinors: c.acceptsMinors,
    // Com política de idade a data de nascimento é sempre REQUIRED (mesma regra da agenda).
    requiredFields: requiredFields && effectiveRequiredFields(requiredFields, agePolicy(c)),
  };
};

// ─── Helpers ────────────────────────────────────────────────────────────────

async function requireCampaign(id: number): Promise<CampanhaRow> {
  const campaign = await CaptacaoCampanhaModel.findById(id);
  if (!campaign) throw notFound(CAMPAIGN_NOT_FOUND);
  return campaign;
}

/** Campanha travada FOR UPDATE e relida dentro da transação (404 se sumiu). */
async function lockCampaign(tx: Prisma.TransactionClient, id: number): Promise<CampanhaRow> {
  if (!(await CaptacaoCampanhaModel.lockForUpdate(tx, id))) throw notFound(CAMPAIGN_NOT_FOUND);
  const locked = await CaptacaoCampanhaModel.findById(id, tx);
  if (!locked) throw notFound(CAMPAIGN_NOT_FOUND);
  return locked;
}

const PARTNER_NOT_FOUND = () => validationError({ partnerId: "Parceiro não encontrado" });

/** O parceiro a vincular existe e está ativo; o que já está vinculado fica como está (mesmo inativo). */
async function assertPartnerUsable(tx: Prisma.TransactionClient, partnerId: number, currentPartnerId: number | null) {
  if (partnerId === currentPartnerId) return;
  const partner = await CaptacaoParceiroModel.findById(partnerId, tx);
  if (!partner) throw PARTNER_NOT_FOUND();
  if (!partner.active) throw validationError({ partnerId: "Parceiro inativo" });
}

/**
 * O tipo de ação a escolher existe e está ATIVO (422/400 por campo senão). Devolve o código LEGADO a gravar em action_type (compat).
 * Só é chamado quando o tipo MUDA: o já usado pela campanha fica como está (mesmo inativo).
 */
async function usableActionTypeCode(tx: Prisma.TransactionClient, actionTypeId: number) {
  const type = await CaptacaoTipoAcaoModel.findById(actionTypeId, tx);
  if (!type) throw validationError({ actionTypeId: "Tipo de ação não encontrado" });
  if (!type.ativo) throw validationError({ actionTypeId: "Tipo de ação inativo" });
  return legacyActionTypeCode(type.nomeKey);
}

const CAMPAIGN_CONFLICT = (fields: Record<string, string>) =>
  new CaptacaoError(409, "CAMPAIGN_CONFLICT", "Já existe uma campanha com este endereço ou código", fields);

/** 409 por campo se slug/código já pertencem a OUTRA campanha (o UNIQUE do banco continua como rede de segurança). */
async function assertUnique(tx: Prisma.TransactionClient, slug: string | undefined, campaignCode: string | undefined, exceptId: number | null) {
  const taken = await CaptacaoCampanhaModel.conflicts(slug, campaignCode, exceptId, tx);
  const fields: Record<string, string> = {};
  if (taken.slug) fields.slug = "Em uso";
  if (taken.campaignCode) fields.campaignCode = "Em uso";
  if (Object.keys(fields).length) throw CAMPAIGN_CONFLICT(fields);
}

/** Corrida pega pelo UNIQUE (alvo slug ou código, quando o driver informa) ou pela FK do parceiro (apagado no meio). */
function mapWriteError(err: unknown): never {
  if (prismaCode(err) === "P2003") {
    // FK violada por corrida (parceiro ou tipo de ação apagado entre a conferência e o INSERT/UPDATE).
    const text = `${(err as Error)?.message ?? ""} ${JSON.stringify((err as { meta?: unknown })?.meta ?? {})}`;
    if (/action_type_id|actionTypeId/.test(text)) throw validationError({ actionTypeId: "Tipo de ação não encontrado" });
    throw PARTNER_NOT_FOUND();
  }
  if (prismaCode(err) === "P2002") {
    const text = `${(err as Error)?.message ?? ""} ${JSON.stringify((err as { meta?: unknown })?.meta ?? {})}`;
    const code = /campaign_code|campaignCode/.test(text);
    const slug = /slug/.test(text);
    throw CAMPAIGN_CONFLICT({ ...(slug || !code ? { slug: "Em uso" } : {}), ...(code || !slug ? { campaignCode: "Em uso" } : {}) });
  }
  throw err;
}

/** Corpo validado -> colunas. Só as chaves presentes viram dado (update parcial); null limpa os opcionais. */
function toPersistedData(input: CampaignUpdate): Prisma.CaptacaoCampanhaUncheckedUpdateInput {
  const { startsOn, endsOn, goalByBloodType, requiredFields, customGoals: _customGoals, ...rest } = input;
  const data: Record<string, unknown> = { ...rest };
  if (startsOn !== undefined) data.startsOn = dateKeyToDb(startsOn);
  if (endsOn !== undefined) data.endsOn = dateKeyToDb(endsOn);
  // null limpa a coluna (SQL NULL = Prisma.DbNull). NÃO usar Prisma.JsonNull: grava o JSON `null`, que as CHECKs
  // (`... IS NULL OR jsonb_typeof(...) = 'object'`) recusam => 500 (P2039).
  if (goalByBloodType !== undefined) data.goalByBloodType = goalByBloodType === null ? Prisma.DbNull : goalByBloodType;
  if (requiredFields !== undefined) data.requiredFields = requiredFields === null ? Prisma.DbNull : requiredFields;
  return data as Prisma.CaptacaoCampanhaUncheckedUpdateInput;
}

/** Estado final (patch sobre o atual) para as invariantes. */
function finalState(current: CaptacaoCampanha, patch: CampaignUpdate): CampaignInvariantState {
  const pick = <K extends keyof CampaignInvariantState>(key: K, fallback: CampaignInvariantState[K]) =>
    (patch[key as keyof CampaignUpdate] !== undefined ? patch[key as keyof CampaignUpdate] : fallback) as CampaignInvariantState[K];
  return {
    startsOn: patch.startsOn ?? toDateKey(current.startsOn),
    endsOn: patch.endsOn ?? toDateKey(current.endsOn),
    minAge: pick("minAge", current.minAge),
    maxAge: pick("maxAge", current.maxAge),
    acceptsMinors: pick("acceptsMinors", current.acceptsMinors),
    bookingOpensAt: pick("bookingOpensAt", current.bookingOpensAt),
    bookingClosesAt: pick("bookingClosesAt", current.bookingClosesAt),
    audienceKind: pick("audienceKind", current.audienceKind),
    locationType: pick("locationType", current.locationType),
    partnerId: pick("partnerId", current.partnerId),
  };
}

const changedInstant = (a: Date | null | undefined, b: Date | null | undefined) => (a?.getTime() ?? null) !== (b?.getTime() ?? null);

/** Invalida o cache de disponibilidade de todas as agendas da campanha (período, janela de inscrição ou status mudaram). */
async function invalidateCampaignAgendas(campanhaId: number) {
  for (const a of await CaptacaoCampanhaModel.agendas(campanhaId)) invalidateAvailability(a.id);
}

async function buildDetail(c: CampaignSource, now: Date): Promise<CampaignDetail> {
  const [counts, agendas] = await Promise.all([CaptacaoCampanhaModel.counts([c.id]), CaptacaoCampanhaModel.agendas(c.id)]);
  const goals = await loadGoalsView(c.id, counts.get(c.id)?.byStatus.COMPARECEU ?? 0);
  return { ...toListItem(c, counts.get(c.id), now), agendas, agendaPrefill: toAgendaPrefill(c), ...goals };
}

// ─── Casos de uso ───────────────────────────────────────────────────────────

export async function listCampaigns(query: unknown, actor: Actor): Promise<CampaignListResponse> {
  assertManagement(actor);
  const q = parseOrThrow(CampaignListQuerySchema, query);
  const { items, total } = await CaptacaoCampanhaModel.list(q);
  const counts = await CaptacaoCampanhaModel.counts(items.map((c) => c.id));
  return { items: items.map((c) => toListItem(c, counts.get(c.id), actor.now)), total, page: q.page, limit: q.limit };
}

export async function getCampaign(id: number, actor: Actor): Promise<CampaignDetail> {
  assertManagement(actor);
  return buildDetail(await requireCampaign(id), actor.now);
}

export async function createCampaign(body: unknown, actor: Actor): Promise<CampaignDetail> {
  assertManagement(actor);
  const input = parseOrThrow(CampaignInputSchema, body);
  await assertServiceBelongsToUnit(input.unitId, input.serviceId);
  try {
    const created = await db().$transaction(async (tx) => {
      // Pergunta de campanha coleta dado de saúde: precisa do consentimento global vigente. Ordem de lock: head -> campanha.
      const consent = goalsAskQuestions(input.customGoals) ? await lockGlobalConsent(tx) : null;
      await assertUnique(tx, input.slug, input.campaignCode, null);
      const partnerId = campaignKeepsPartner(input) ? (input.partnerId ?? null) : null;
      if (partnerId != null) await assertPartnerUsable(tx, partnerId, null);
      const actionType = await usableActionTypeCode(tx, input.actionTypeId);
      const data = { ...toPersistedData(input), actionType } as Prisma.CaptacaoCampanhaUncheckedCreateInput;
      // Dados pedidos ao doador gravados já com a regra de idade (política de idade => birthDate REQUIRED).
      if (input.requiredFields) {
        data.requiredFields = effectiveRequiredFields(input.requiredFields, agePolicy({ minAge: input.minAge ?? null, maxAge: input.maxAge ?? null, acceptsMinors: input.acceptsMinors }));
      }
      const row = await CaptacaoCampanhaModel.create(
        { ...data, partnerId, status: "DRAFT", createdBy: actor.userId },
        tx,
      );
      await audit("CREATE_CAMPAIGN", actor.userId, actor.now, [{ details: { campaignId: row.id } }], tx);
      if (input.customGoals) await applyCustomGoals(tx, row.id, input.customGoals, actor.userId, actor.now, consent);
      return row;
    });
    return buildDetail(created, actor.now);
  } catch (err) {
    return mapWriteError(err);
  }
}

const APPOINTMENTS_OUTSIDE_PERIOD = (count: number) =>
  new CaptacaoError(
    409,
    "APPOINTMENTS_OUTSIDE_PERIOD",
    `${count} agendamento(s) existente(s) ficariam fora do novo período; reagende ou cancele-os antes`,
    { startsOn: "Há agendamentos fora do período", endsOn: "Há agendamentos fora do período" },
    { appointmentsOutside: count },
  );

const LOCKED_FIELD_LABEL = { unitId: "unidade", serviceId: "serviço", timezone: "fuso" } as const;
const LOCKED_FIELD_MESSAGE = "Travado: a campanha tem agendas vinculadas";

const CAMPAIGN_LOCKED_FIELDS = (fields: string[]) =>
  new CaptacaoError(
    409,
    "CAMPAIGN_LOCKED_FIELDS",
    `Com agendas vinculadas não é possível alterar: ${fields.map((f) => LOCKED_FIELD_LABEL[f as keyof typeof LOCKED_FIELD_LABEL]).join(", ")}`,
    Object.fromEntries(fields.map((f) => [f, LOCKED_FIELD_MESSAGE])),
    { lockedFields: fields },
  );

/** Unidade, serviço e fuso que o patch MUDARIA em relação ao atual (valor igual não conta). */
function changedLockedFields(current: CaptacaoCampanha, patch: CampaignUpdate): string[] {
  return (Object.keys(LOCKED_FIELD_LABEL) as (keyof typeof LOCKED_FIELD_LABEL)[]).filter((f) => patch[f] !== undefined && patch[f] !== current[f]);
}

/**
 * Atualização parcial. Estado final validado (datas, idades, parceiro); mudar o período para deixar
 * agendamento existente fora da janela => 409 com a contagem. Com a campanha travada FOR UPDATE o POST de agendamento
 * (FOR SHARE) espera, então nenhum agendamento novo cai fora da janela nova.
 */
export async function updateCampaign(id: number, body: unknown, actor: Actor): Promise<CampaignDetail> {
  assertManagement(actor);
  const patch = parseOrThrow(CampaignUpdateSchema, body);
  const current = await requireCampaign(id);
  if (patch.unitId !== undefined || patch.serviceId !== undefined) {
    await assertServiceBelongsToUnit(patch.unitId ?? current.unitId, patch.serviceId ?? current.serviceId);
  }
  if (Object.keys(patch).length === 0) return buildDetail(current, actor.now);
  try {
    const { saved, periodChanged } = await db().$transaction(async (tx) => {
      const consent = goalsAskQuestions(patch.customGoals) ? await lockGlobalConsent(tx) : null;
      const locked = await lockCampaign(tx, id);
      const final = finalState(locked, patch);
      const errors = campaignInvariantErrors(final);
      if (Object.keys(errors).length) throw validationError(errors);
      // Unidade, serviço e fuso das agendas vinculadas derivam dos da campanha: travados enquanto houver agenda.
      const locking = changedLockedFields(locked, patch);
      if (locking.length && (await CaptacaoCampanhaModel.countAgendas(id, tx)) > 0) throw CAMPAIGN_LOCKED_FIELDS(locking);
      if (patch.slug !== undefined || patch.campaignCode !== undefined) {
        await assertUnique(tx, patch.slug !== locked.slug ? patch.slug : undefined, patch.campaignCode !== locked.campaignCode ? patch.campaignCode : undefined, id);
      }
      const periodChanged = final.startsOn !== toDateKey(locked.startsOn) || final.endsOn !== toDateKey(locked.endsOn);
      const windowChanged = changedInstant(locked.bookingOpensAt, final.bookingOpensAt) || changedInstant(locked.bookingClosesAt, final.bookingClosesAt);
      if (periodChanged) {
        const outside = await CaptacaoCampanhaModel.countHoldingOutside(id, dateKeyToDb(final.startsOn!), dateKeyToDb(final.endsOn!), actor.now, tx);
        if (outside > 0) throw APPOINTMENTS_OUTSIDE_PERIOD(outside);
      }
      const data = toPersistedData(patch);
      if (patch.actionTypeId !== undefined && patch.actionTypeId !== locked.actionTypeId) {
        data.actionType = await usableActionTypeCode(tx, patch.actionTypeId);
      }
      // Estado final dos dados pedidos ao doador: reaplica a regra de idade quando ele ou a política de idade mudam.
      // Não invalida disponibilidade: é só prefill e não afeta agendas existentes.
      const finalRequired = patch.requiredFields !== undefined ? patch.requiredFields : parseRequiredFields(locked.requiredFields);
      const touchesAge = patch.minAge !== undefined || patch.maxAge !== undefined || patch.acceptsMinors !== undefined;
      if (finalRequired && (patch.requiredFields !== undefined || touchesAge)) {
        data.requiredFields = effectiveRequiredFields(finalRequired, agePolicy({ minAge: final.minAge ?? null, maxAge: final.maxAge ?? null, acceptsMinors: final.acceptsMinors === true }));
      }
      if (!campaignKeepsPartner(final)) {
        // Público ABERTO e local diferente de PARCEIRO: o parceiro não se aplica; zera (o que estiver gravado ou enviado).
        if (final.partnerId != null) data.partnerId = null;
      } else if (final.partnerId != null) {
        await assertPartnerUsable(tx, final.partnerId, locked.partnerId);
      }
      // Mudar o público (aberto <-> fechado) zera o convite e avança o instante de troca: um link antigo nunca ressuscita
      // quando a campanha volta a ser fechada (o próximo GET do convite gera hash, código curto e token novos).
      const audienceChanged = final.audienceKind !== locked.audienceKind;
      if (audienceChanged) {
        data.inviteTokenHash = null;
        data.inviteShortCode = null;
        data.inviteRotatedAt = nextInviteRotation(actor.now, locked.inviteRotatedAt);
        // E-mails de convite ainda não enviados levam o token do link que acabou de morrer: saem do outbox.
        await CaptacaoEmailOutboxModel.clearInvites(tx, id, actor.now, "AUDIENCE_CHANGED");
      }
      const row = await CaptacaoCampanhaModel.update(id, data, tx);
      await audit("UPDATE_CAMPAIGN", actor.userId, actor.now, [{ details: { campaignId: id, fields: Object.keys(patch).sort() } }], tx);
      if (patch.customGoals) await applyCustomGoals(tx, id, patch.customGoals, actor.userId, actor.now, consent);
      return { saved: row, periodChanged: periodChanged || windowChanged || audienceChanged };
    });
    if (periodChanged) await invalidateCampaignAgendas(id);
    return buildDetail(saved, actor.now);
  } catch (err) {
    if (prismaCode(err) === "P2025") throw notFound(CAMPAIGN_NOT_FOUND);
    return mapWriteError(err);
  }
}

const INVALID_TRANSITION = (from: CampaignStatus, to: CampaignStatus) =>
  new CaptacaoError(409, "INVALID_TRANSITION", `Transição de status inválida (${from} -> ${to})`, undefined, { from, to });

/**
 * PATCH /status. A transição parte do status EFETIVO (ACTIVE/PAUSED com fim passado já é ENDED, terminal). Ativar exige
 * o fim do período ainda não passado. Só fecha/abre a oferta de novas vagas: agendamentos existentes não são tocados.
 */
export async function changeCampaignStatus(id: number, body: unknown, actor: Actor): Promise<CampaignDetail> {
  assertManagement(actor);
  const { status: to } = parseOrThrow(CampaignStatusPatchSchema, body);
  await requireCampaign(id);
  const saved = await db().$transaction(async (tx) => {
    const locked = await lockCampaign(tx, id);
    const today = toLocal(actor.now, locked.timezone).date;
    const from = effectiveCampaignStatus(locked.status, locked.endsOn, today);
    if (!canTransitionCampaign(from, to)) throw INVALID_TRANSITION(from, to);
    if (to === "ACTIVE" && toDateKey(locked.endsOn) < today) {
      throw validationError({ status: "O período já terminou; ajuste a data de fim antes de ativar" });
    }
    const row = await CaptacaoCampanhaModel.update(id, { status: to }, tx);
    await audit("SET_CAMPAIGN_STATUS", actor.userId, actor.now, [{ details: { campaignId: id, from, to } }], tx);
    return row;
  });
  await invalidateCampaignAgendas(id);
  return buildDetail(saved, actor.now);
}

const HAS_AGENDAS = (count?: number) =>
  new CaptacaoError(409, "HAS_AGENDAS", "A campanha tem agendas vinculadas; não pode ser excluída", undefined, count == null ? undefined : { agendas: count });

const HAS_GOAL_ANSWERS = () =>
  new CaptacaoError(409, "HAS_GOAL_ANSWERS", "Há respostas de agendamentos às metas da campanha; ela não pode ser excluída");

export async function deleteCampaign(id: number, actor: Actor): Promise<void> {
  assertManagement(actor);
  await requireCampaign(id);
  try {
    await db().$transaction(async (tx) => {
      await lockCampaign(tx, id);
      const agendas = await CaptacaoCampanhaModel.countAgendas(id, tx);
      if (agendas > 0) throw HAS_AGENDAS(agendas);
      // Agenda desvinculada pode ter deixado respostas às metas: o histórico (FK RESTRICT) barra a exclusão.
      if (await CaptacaoCampanhaMetaModel.hasAnswers(id, tx)) throw HAS_GOAL_ANSWERS();
      await CaptacaoCampanhaModel.delete(id, tx);
      await audit("DELETE_CAMPAIGN", actor.userId, actor.now, [{ details: { campaignId: id } }], tx);
    });
  } catch (err) {
    if (prismaCode(err) === "P2003") throw HAS_AGENDAS();
    if (prismaCode(err) === "P2025") throw notFound(CAMPAIGN_NOT_FOUND);
    throw err;
  }
}

const CAMPAIGN_CLOSED = () =>
  new CaptacaoError(409, "CAMPAIGN_CLOSED", "A campanha está encerrada ou cancelada; não gera novas agendas");

/** Campanha ENDED (inclui o fim passado derivado) ou CANCELLED não recebe novas agendas, geradas ou vinculadas. */
function assertCampaignOpen(campaign: CampanhaRow, now: Date) {
  const status = effectiveCampaignStatus(campaign.status, campaign.endsOn, toLocal(now, campaign.timezone).date);
  if (status === "ENDED" || status === "CANCELLED") throw CAMPAIGN_CLOSED();
}

/**
 * Unidade, serviço e fuso da agenda precisam ser os da campanha (a oferta pública usa o fuso da AGENDA, com a janela da
 * campanha em datas locais dela). 400 com `fields` por campo divergente.
 */
function assertAgendaMatchesCampaign(agenda: { unitId?: number; serviceId?: number; timezone?: string }, campaign: CampanhaRow) {
  const mismatch: Record<string, string> = {};
  if (agenda.unitId !== campaign.unitId) mismatch.unitId = "Deve ser a unidade da campanha";
  if (agenda.serviceId !== campaign.serviceId) mismatch.serviceId = "Deve ser o serviço da campanha";
  if (agenda.timezone !== campaign.timezone) mismatch.timezone = "Deve ser o fuso da campanha";
  if (Object.keys(mismatch).length) throw validationError(mismatch);
}

/**
 * Gera uma agenda DRAFT vinculada à campanha. O corpo é o payload COMPLETO de agenda (os mesmos campos de POST /agendas)
 * mais `regras` e `bloqueios` opcionais, validado pela MESMA regra (createAgendaInTx). unitId/serviceId precisam ser os da
 * campanha. Locks: consentimento global (SHARE) -> campanha (FOR UPDATE).
 */
export async function generateCampaignAgenda(id: number, body: unknown, actor: Actor) {
  assertManagement(actor);
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw validationError({ _: "Corpo inválido" });
  assertNoLegacyConsentFields(body);
  const { regras, bloqueios, ...agendaBody } = body as Record<string, unknown>;
  const input = parseOrThrow(AgendaInputSchema, agendaBody);
  if (input.status !== "DRAFT") throw validationError({ status: "A agenda gerada nasce em rascunho; ative-a depois, na própria agenda" });
  const parsedRegras = regras === undefined ? [] : parseOrThrow(AgendaRegrasPutSchema, { regras }).regras;
  const parsedBloqueios = bloqueios === undefined ? [] : parseOrThrow(BloqueiosPutSchema, { bloqueios }).bloqueios;
  await requireCampaign(id);
  await assertServiceBelongsToUnit(input.unitId, input.serviceId);
  try {
    const agenda = await db().$transaction(async (tx) => {
      const consent = await lockGlobalConsent(tx);
      const campaign = await lockCampaign(tx, id);
      assertCampaignOpen(campaign, actor.now);
      assertAgendaMatchesCampaign(input, campaign);
      const created = await createAgendaInTx(tx, input, consent, { campanhaId: id, regras: parsedRegras, bloqueios: parsedBloqueios });
      await audit("GENERATE_CAMPAIGN_AGENDA", actor.userId, actor.now, [{ agendaId: created.id, details: { campaignId: id } }], tx);
      return (await CaptacaoAgendaModel.findById(created.id, tx)) ?? created;
    });
    return { campaignId: id, agenda: toAgendaDto(agenda) };
  } catch (err) {
    if (prismaCode(err) === "P2002") throw SLUG_TAKEN();
    return mapPendingConsentMigration(err);
  }
}

const AGENDA_NOT_FOUND = () => new CaptacaoError(404, "AGENDA_NOT_FOUND", "Agenda não encontrada");

const AGENDA_ALREADY_LINKED = (campaignId: number) =>
  new CaptacaoError(409, "AGENDA_ALREADY_LINKED", "A agenda está vinculada a outra campanha; desvincule-a dela antes", undefined, { campaignId });

const AGENDA_OUTSIDE_PERIOD = (count: number) =>
  new CaptacaoError(
    409,
    "APPOINTMENTS_OUTSIDE_PERIOD",
    `${count} agendamento(s) da agenda estão fora do período da campanha; reagende ou cancele-os antes de vincular`,
    undefined,
    { appointmentsOutside: count },
  );

type LockedAgenda = NonNullable<Awaited<ReturnType<typeof CaptacaoAgendaModel.findById>>>;

/**
 * Transação comum de vincular/desvincular: locks consentimento global -> campanha -> agenda, depois relê a agenda.
 * `decide` devolve o novo `campanhaId` (ou undefined se for no-op idempotente: nada gravado nem auditado).
 */
async function changeAgendaLink(
  id: number,
  agendaId: number,
  actor: Actor,
  action: "LINK_CAMPAIGN_AGENDA" | "UNLINK_CAMPAIGN_AGENDA",
  decide: (tx: Prisma.TransactionClient, campaign: CampanhaRow, agenda: LockedAgenda) => Promise<number | null | undefined>,
) {
  await requireCampaign(id);
  const { agenda, changed } = await db().$transaction(async (tx) => {
    await lockGlobalConsent(tx);
    const campaign = await lockCampaign(tx, id);
    if (!(await CaptacaoAgendaModel.lockForUpdate(tx, agendaId))) throw AGENDA_NOT_FOUND();
    const current = await CaptacaoAgendaModel.findById(agendaId, tx);
    if (!current) throw AGENDA_NOT_FOUND();
    const next = await decide(tx, campaign, current);
    if (next === undefined) return { agenda: current, changed: false };
    await CaptacaoAgendaModel.update(agendaId, { campanhaId: next }, tx);
    await audit(action, actor.userId, actor.now, [{ agendaId, details: { campaignId: id, campaignStatus: campaign.status, agendaStatus: current.status } }], tx);
    return { agenda: (await CaptacaoAgendaModel.findById(agendaId, tx)) ?? current, changed: true };
  });
  // A oferta pública passa (ou deixa) de ser limitada pela campanha: o cache da agenda não vale mais.
  if (changed) invalidateAvailability(agendaId);
  return { campaignId: id, agenda: toAgendaDto(agenda) };
}

/**
 * PUT /campanhas/:id/agendas/:agendaId: vincula uma agenda comum (sem campanha) à campanha. Idempotente se já é desta
 * campanha. Exige campanha aberta, mesma unidade/serviço/fuso e nenhum agendamento retendo vaga fora do período da campanha.
 * Os indicadores passam a incluir o histórico inteiro da agenda (derivado, sem snapshot).
 */
export async function linkCampaignAgenda(id: number, agendaId: number, actor: Actor) {
  assertManagement(actor);
  return changeAgendaLink(id, agendaId, actor, "LINK_CAMPAIGN_AGENDA", async (tx, campaign, agenda) => {
    if (agenda.campanhaId === id) return undefined;
    assertCampaignOpen(campaign, actor.now);
    if (agenda.campanhaId != null) throw AGENDA_ALREADY_LINKED(agenda.campanhaId);
    assertAgendaMatchesCampaign(agenda, campaign);
    const outside = await CaptacaoCampanhaModel.countAgendaHoldingOutside(agendaId, campaign.startsOn, campaign.endsOn, actor.now, tx);
    if (outside > 0) throw AGENDA_OUTSIDE_PERIOD(outside);
    return id;
  });
}

/** DELETE /campanhas/:id/agendas/:agendaId: desvincula (idempotente se já sem campanha; 409 se é de OUTRA campanha). */
export async function unlinkCampaignAgenda(id: number, agendaId: number, actor: Actor) {
  assertManagement(actor);
  return changeAgendaLink(id, agendaId, actor, "UNLINK_CAMPAIGN_AGENDA", async (_tx, _campaign, agenda) => {
    if (agenda.campanhaId == null) return undefined;
    if (agenda.campanhaId !== id) throw AGENDA_ALREADY_LINKED(agenda.campanhaId);
    return null;
  });
}
