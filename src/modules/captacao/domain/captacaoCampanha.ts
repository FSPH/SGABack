// Contrato (zod) e domínio puro das Campanhas da Captação (sem I/O, sem framework). É a fonte única para o back e
// para o front: status, transições, limites, invariantes e a janela que a campanha impõe às agendas vinculadas.
// Os limites espelham os CHECKs das migrations 20261109000001_captacao_campanhas e 20261110000001_captacao_parceiros (LIMITS.campaign em captacao.ts).
//
// Regra central (decisão do controlador): o período e o status da campanha LIMITAM de verdade as agendas vinculadas.
// Fora de [startsOn, endsOn] (datas locais no fuso da AGENDA), ou com a campanha diferente de ACTIVE, a agenda não oferece
// vagas e não é exibida ao público (404 fail-closed). A janela de inscrição (bookingOpensAt/ClosesAt, instantes com fuso)
// também limita: fora dela a oferta fecha. Metas são só indicador: nunca bloqueiam.
import { z } from "zod";
import { HIDDEN_CHARS_RE } from "./captacaoEmailTemplate.ts";
import { CustomGoalsSchema, progressPct, type CampaignGoalsDto, type GoalsProgress } from "./captacaoMetas.ts";
import { DateKeySchema, LIMITS, RequiredFieldsSchema, SLUG_RE, TimeZoneSchema, onlyDigits, queryId, queryInt, type RequiredFields } from "./captacao.ts";

// ─── Domínios fechados ──────────────────────────────────────────────────────

export const CAMPAIGN_STATUSES = ["DRAFT", "ACTIVE", "PAUSED", "ENDED", "CANCELLED"] as const;
/** Códigos LEGADOS de captacao_campanhas.action_type (CHECK mantida por compat). O tipo de verdade é actionTypeId (captacao_tipos_acao). */
export const CAMPAIGN_ACTION_TYPES = [
  "COLETA_EXTERNA_MOVEL",
  "MUTIRAO",
  "CAMPANHA_ONLINE",
  "FIXA_NO_HEMOCENTRO",
  "ESTOQUE_CRITICO",
  "DATA_COMEMORATIVA",
  "OUTRO",
] as const;
export const CAMPAIGN_LOCATION_TYPES = ["UNIDADE_FIXA", "UNIDADE_MOVEL", "PARCEIRO"] as const;
export const CAMPAIGN_AUDIENCE_KINDS = ["ABERTO", "FECHADO_PARCEIRO"] as const;
export const BLOOD_TYPES = ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"] as const;

export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];
export type CampaignActionType = (typeof CAMPAIGN_ACTION_TYPES)[number];
export type CampaignLocationType = (typeof CAMPAIGN_LOCATION_TYPES)[number];
export type CampaignAudienceKind = (typeof CAMPAIGN_AUDIENCE_KINDS)[number];
export type BloodType = (typeof BLOOD_TYPES)[number];

/** Código da campanha: maiúsculas, dígitos e hífen (estilo "blood drive code"), 3..20, começa e termina por alfanumérico. */
export const CAMPAIGN_CODE_RE = /^[A-Z0-9](?:[A-Z0-9-]{1,18})[A-Z0-9]$/;

// ─── Transições de status ───────────────────────────────────────────────────

/**
 * Máquina de estados. ENDED e CANCELLED são terminais. ENDED também é DERIVADO de `endsOn` passado
 * (effectiveCampaignStatus): ninguém precisa encerrar a campanha à mão para ela deixar de oferecer vagas.
 */
export const CAMPAIGN_TRANSITIONS: Readonly<Record<CampaignStatus, readonly CampaignStatus[]>> = {
  DRAFT: ["ACTIVE", "CANCELLED"],
  ACTIVE: ["PAUSED", "ENDED", "CANCELLED"],
  PAUSED: ["ACTIVE", "ENDED", "CANCELLED"],
  ENDED: [],
  CANCELLED: [],
};

export const canTransitionCampaign = (from: CampaignStatus, to: CampaignStatus): boolean => CAMPAIGN_TRANSITIONS[from].includes(to);

type DateLike = string | Date;
const dateKey = (value: DateLike): string => (typeof value === "string" ? value.slice(0, 10) : value.toISOString().slice(0, 10));

/** ACTIVE/PAUSED com `endsOn` anterior a `today` (data local) já é ENDED; os demais status valem como gravados. */
export function effectiveCampaignStatus(status: string, endsOn: DateLike, today: string): CampaignStatus {
  if ((status === "ACTIVE" || status === "PAUSED") && dateKey(endsOn) < today) return "ENDED";
  return status as CampaignStatus;
}

// ─── Janela que a campanha impõe à agenda ───────────────────────────────────

/**
 * Campos da campanha que decidem a oferta de uma agenda vinculada. `bookingOpensAt/ClosesAt` são INSTANTES (com fuso);
 * ausente/null = sem limite naquela ponta.
 */
export type CampaignGate = {
  status: string;
  startsOn: DateLike;
  endsOn: DateLike;
  bookingOpensAt?: DateLike | null;
  bookingClosesAt?: DateLike | null;
};

/** Datas locais inclusivas (fuso da agenda). */
export type BookingWindow = { from: string; to: string };

/** Janela vazia (from > to): a campanha não está ACTIVE, então nenhuma data é reservável. */
export const CLOSED_WINDOW: BookingWindow = { from: "9999-12-31", to: "0001-01-01" };

/**
 * Janela de datas reserváveis imposta pela campanha: null = sem campanha (sem restrição); campanha diferente de
 * ACTIVE = janela fechada; ACTIVE = [startsOn, endsOn]. A janela efetiva da agenda é a interseção desta com as
 * regras da agenda e com maxAdvanceDays (captacaoSlots.computeAvailability).
 */
export function campaignBookingWindow(campaign: CampaignGate | null | undefined): BookingWindow | null {
  if (!campaign) return null;
  if (campaign.status !== "ACTIVE") return CLOSED_WINDOW;
  return { from: dateKey(campaign.startsOn), to: dateKey(campaign.endsOn) };
}

const instantMs = (value: DateLike | null | undefined): number | null => {
  if (value == null) return null;
  const ms = (value instanceof Date ? value : new Date(value)).getTime();
  return Number.isNaN(ms) ? null : ms;
};

/**
 * A campanha impede a agenda de ser OFERECIDA (vitrine, página, POST)? `today` = data local no fuso da AGENDA; `now` = o
 * instante. Fail-closed: status diferente de ACTIVE, antes de startsOn, depois de endsOn (ENDED derivado) OU fora da
 * janela de inscrição em INSTANTE (antes de bookingOpensAt ou depois de bookingClosesAt). A oferta só existe dentro de
 * [startsOn, endsOn] E da janela de inscrição: abrir inscrições antes de startsOn não pré-abre a oferta.
 */
export function campaignBlocksOffer(campaign: CampaignGate | null | undefined, today: string, now: Date): boolean {
  if (!campaign) return false;
  const window = campaignBookingWindow(campaign)!;
  if (today < window.from || today > window.to) return true;
  const opens = instantMs(campaign.bookingOpensAt);
  const closes = instantMs(campaign.bookingClosesAt);
  const t = now.getTime();
  return (opens != null && t < opens) || (closes != null && t > closes);
}

// ─── Invariantes (estado final) ─────────────────────────────────────────────

/** Subconjunto do estado final conferido pelas invariantes (create: o corpo; update: patch sobre o atual). */
export type CampaignInvariantState = {
  startsOn?: string | null;
  endsOn?: string | null;
  minAge?: number | null;
  maxAge?: number | null;
  acceptsMinors?: boolean | null;
  bookingOpensAt?: Date | null;
  bookingClosesAt?: Date | null;
  audienceKind?: string | null;
  locationType?: string | null;
  partnerId?: number | null;
};

export const PARTNER_REQUIRED_AUDIENCE = "Público fechado exige um parceiro";
export const PARTNER_REQUIRED_LOCATION = "Local parceiro exige um parceiro";

/**
 * O parceiro só faz sentido com local PARCEIRO ou público FECHADO_PARCEIRO; fora disso o vínculo é zerado (o service
 * aplica, para a campanha nunca guardar um parceiro que o tipo/público não usa).
 */
export const campaignKeepsPartner = (c: { audienceKind?: string | null; locationType?: string | null }): boolean =>
  c.audienceKind === "FECHADO_PARCEIRO" || c.locationType === "PARCEIRO";

/** Erros por campo do estado final (vazio = ok). Fonte única do create, do update e do status. */
export function campaignInvariantErrors(c: CampaignInvariantState): Record<string, string> {
  const fields: Record<string, string> = {};
  if (c.startsOn && c.endsOn && c.endsOn < c.startsOn) fields.endsOn = "O fim deve ser igual ou posterior ao início";
  if (c.minAge != null && c.maxAge != null && c.minAge > c.maxAge) fields.maxAge = "Idade mínima deve ser menor ou igual à máxima";
  if (c.minAge != null && c.minAge < LIMITS.adultAge && c.acceptsMinors !== true) {
    fields.acceptsMinors = "Idade mínima abaixo de 18 anos exige aceitar menores";
  }
  if (c.bookingOpensAt && c.bookingClosesAt && c.bookingClosesAt.getTime() <= c.bookingOpensAt.getTime()) {
    fields.bookingClosesAt = "O fechamento das inscrições deve ser posterior à abertura";
  }
  if (c.partnerId == null) {
    if (c.audienceKind === "FECHADO_PARCEIRO") fields.partnerId = PARTNER_REQUIRED_AUDIENCE;
    else if (c.locationType === "PARCEIRO") fields.partnerId = PARTNER_REQUIRED_LOCATION;
  }
  return fields;
}

// ─── Primitivos zod ─────────────────────────────────────────────────────────

const C = LIMITS.campaign;
const positiveInt = z.number().int().min(1).max(2_147_483_647);
const blankToNull = (v: unknown) => (typeof v === "string" && v.trim() === "" ? null : v);
/** Opcional e anulável; texto em branco vira null. */
export const opt = <T extends z.ZodTypeAny>(schema: T) => z.preprocess(blankToNull, schema.nullable().optional());
export const optText = (max: number) => opt(z.string().trim().max(max));
const goal = z.number().int().min(1).max(C.goalMax);

const HTTPS_PREFIX_RE = /^https:\/\//i;
const INVALID_URL_MESSAGE = "Informe uma URL https válida";

/**
 * URL https (sem credenciais) para logo e materiais. O valor cru precisa começar por `https://` (rejeita `https:x`) e
 * é gravado na forma normalizada (`URL.href`: esquema em minúsculas), a que o CHECK `LIKE 'https://%'` do banco aceita.
 */
export const HttpsUrlSchema = z
  .string()
  .trim()
  .max(C.url)
  .transform((v, ctx) => {
    try {
      const u = new URL(v);
      if (HTTPS_PREFIX_RE.test(v) && u.protocol === "https:" && !u.username && !u.password && u.href.length <= C.url) return u.href;
    } catch {
      // cai no issue abaixo
    }
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: INVALID_URL_MESSAGE });
    return z.NEVER;
  });

/** Texto público: sem caracteres bidi/invisíveis (mesma regra dos textos de e-mail), para não disfarçar conteúdo. */
const publicTextSchema = opt(
  z
    .string()
    .trim()
    .max(C.publicText)
    .refine((v) => !HIDDEN_CHARS_RE.test(v), "Texto contém caracteres invisíveis ou de direção não permitidos"),
);

const CampaignDateTimeSchema = z
  .string()
  .datetime({ offset: true, message: "Data e hora inválidas (use ISO 8601 com fuso)" })
  .transform((v) => new Date(v));

const BudgetSchema = z
  .number()
  .min(0)
  .max(C.budgetMax)
  .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, "No máximo 2 casas decimais");

const GoalByBloodTypeSchema = z.record(z.enum(BLOOD_TYPES), z.number().int().min(0).max(C.goalMax));

// ─── Entrada (create / update) ──────────────────────────────────────────────

/** Siglas das 27 unidades federativas (26 estados + DF). */
export const BRAZIL_UFS = [
  "AC", "AL", "AP", "AM", "BA", "CE", "DF", "ES", "GO", "MA", "MT", "MS", "MG", "PA",
  "PB", "PR", "PE", "PI", "RJ", "RN", "RS", "RO", "RR", "SC", "SP", "SE", "TO",
] as const;

const isBrazilUf = (v: string) => (BRAZIL_UFS as readonly string[]).includes(v);

/** Endereço (campanha e parceiro): mesmos limites e validações, fonte única. */
export const addressShape = {
  addressLine: optText(C.addressLine),
  addressNumber: optText(C.addressNumber),
  addressComplement: optText(C.addressComplement),
  district: optText(C.district),
  city: optText(C.city),
  state: opt(z.string().trim().toUpperCase().refine(isBrazilUf, "UF inválida")),
  zip: opt(
    z
      .string()
      .trim()
      .transform(onlyDigits)
      .refine((d) => d.length === 8, "CEP deve ter 8 dígitos"),
  ),
};

/** Campos aceitos, sem defaults (o update é parcial: campo ausente = não muda). `status` NÃO entra: só PATCH /status. */
const campaignShape = {
  name: z.string().trim().min(C.name.min).max(C.name.max),
  slug: z.string().trim().min(C.slug.min).max(C.slug.max).regex(SLUG_RE, "Use letras minúsculas, números e hífens"),
  campaignCode: z
    .string()
    .trim()
    .toUpperCase()
    .min(C.code.min)
    .max(C.code.max)
    .regex(CAMPAIGN_CODE_RE, "Use letras, números e hífen (começando e terminando por letra ou número)"),
  /** Tipo de ação (captacao_tipos_acao). Existência e situação (ativo) são conferidas no service. */
  actionTypeId: positiveInt,
  description: optText(C.description),
  publicText: publicTextSchema,
  startsOn: DateKeySchema,
  endsOn: DateKeySchema,
  timezone: TimeZoneSchema,
  bookingOpensAt: opt(CampaignDateTimeSchema),
  bookingClosesAt: opt(CampaignDateTimeSchema),
  unitId: positiveInt,
  serviceId: positiveInt,
  locationType: z.enum(CAMPAIGN_LOCATION_TYPES),
  ...addressShape,
  locationNotes: optText(C.locationNotes),
  goalDonors: goal,
  goalBags: opt(goal),
  goalAppointments: opt(goal),
  goalFirstTimePct: opt(z.number().int().min(0).max(100)),
  goalByBloodType: opt(GoalByBloodTypeSchema),
  minAge: opt(z.number().int().min(LIMITS.age.min).max(LIMITS.age.max)),
  maxAge: opt(z.number().int().min(LIMITS.age.min).max(LIMITS.age.max)),
  acceptsMinors: z.boolean(),
  minWeightKg: opt(z.number().int().min(1).max(C.minWeightKgMax)),
  /** Prefill dos "Dados pedidos ao doador" das agendas geradas (não restringe a agenda). Ausente = não muda; null = volta ao padrão da agenda. */
  requiredFields: opt(RequiredFieldsSchema),
  priorityBloodTypes: z.array(z.enum(BLOOD_TYPES)).max(BLOOD_TYPES.length).transform((v) => [...new Set(v)]),
  audienceKind: z.enum(CAMPAIGN_AUDIENCE_KINDS),
  preDonationGuidance: optText(C.preDonationGuidance),
  responsibleUserId: opt(positiveInt),
  /** Parceiro cadastrado (captacao_parceiros). Obrigatório com local PARCEIRO ou público FECHADO_PARCEIRO (invariante). */
  partnerId: opt(positiveInt),
  utmSource: optText(C.utm),
  utmMedium: optText(C.utm),
  utmCampaign: optText(C.utm),
  materialUrls: z.array(HttpsUrlSchema).max(C.materialUrlsMax),
  internalNotes: optText(C.internalNotes),
  budgetPlanned: opt(BudgetSchema),
  budgetActual: opt(BudgetSchema),
  /** Metas personalizadas e situações prioritárias: lista COMPLETA (replace-all por id; ver captacaoMetas). Ausente = não muda. */
  customGoals: CustomGoalsSchema.optional(),
};

const invariantIssues = (c: CampaignInvariantState, ctx: z.RefinementCtx) => {
  for (const [path, message] of Object.entries(campaignInvariantErrors(c))) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
  }
};

/**
 * POST /campanhas. `.strict()`: campo desconhecido (inclusive `status`, `id`, `createdBy`) => 400. Nasce sempre DRAFT.
 * Obrigatórios: name, slug, campaignCode, actionTypeId, startsOn, endsOn, unitId, serviceId, locationType, goalDonors;
 * partnerId é obrigatório se locationType = PARCEIRO ou audienceKind = FECHADO_PARCEIRO.
 * Existência da unidade e do serviço (e que o serviço pertence à unidade) e do parceiro (existente e ativo) é conferida no service.
 */
export const CampaignInputSchema = z
  .object({
    ...campaignShape,
    timezone: TimeZoneSchema.default("America/Sao_Paulo"),
    acceptsMinors: z.boolean().default(false),
    audienceKind: z.enum(CAMPAIGN_AUDIENCE_KINDS).default("ABERTO"),
    priorityBloodTypes: campaignShape.priorityBloodTypes.default([]),
    materialUrls: campaignShape.materialUrls.default([]),
  })
  .strict()
  .superRefine(invariantIssues);
export type CampaignInput = z.infer<typeof CampaignInputSchema>;

/** PUT /campanhas/:id (parcial; campo ausente = não muda; null limpa os opcionais). Invariantes sobre o ESTADO FINAL no service. */
export const CampaignUpdateSchema = z.object(campaignShape).partial().strict();
export type CampaignUpdate = z.infer<typeof CampaignUpdateSchema>;

/** PATCH /campanhas/:id/status. */
export const CampaignStatusPatchSchema = z.object({ status: z.enum(CAMPAIGN_STATUSES) }).strict();
export type CampaignStatusPatch = z.infer<typeof CampaignStatusPatchSchema>;

/** GET /campanhas (query string; parâmetro desconhecido => 400). */
export const CampaignListQuerySchema = z
  .object({
    status: z.enum(CAMPAIGN_STATUSES).optional(),
    /** Filtro legado por código (compat). */
    actionType: z.enum(CAMPAIGN_ACTION_TYPES).optional(),
    actionTypeId: queryId,
    unitId: queryId,
    serviceId: queryId,
    q: z.string().trim().min(2).max(100).optional(),
    page: queryInt(1, 100_000, 1),
    limit: queryInt(1, C.pageMax, 20),
  })
  .strict();
export type CampaignListQuery = z.infer<typeof CampaignListQuerySchema>;

// ─── Saída (contrato para o front) ──────────────────────────────────────────

/** Indicadores agregados da campanha (somente leitura, SEM dado pessoal), derivados dos agendamentos das agendas vinculadas. */
export type CampaignIndicators = {
  totalAgendas: number;
  /** AGENDADO (confirmados e ainda não atendidos). Pendentes de confirmação não entram. */
  scheduled: number;
  /** COMPARECEU. */
  attended: number;
  /** FALTOU. */
  noShow: number;
  /** CANCELADO. */
  cancelled: number;
  /** Meta é só indicador (pode passar de 100). `pct` null quando não há meta ou ela é inválida. */
  progress: {
    /** comparecidos x goalDonors. */
    donors: { goal: number; value: number; pct: number | null };
    /** (scheduled + attended + noShow) x goalAppointments; goal null se a campanha não definiu a meta. */
    appointments: { goal: number | null; value: number; pct: number | null };
  };
};

export { progressPct };

/** Monta os indicadores a partir das contagens agregadas (pura). Metas são só indicador: nunca bloqueiam. */
export function campaignIndicators(
  goals: { goalDonors: number; goalAppointments: number | null },
  counts: { totalAgendas: number; byStatus: Readonly<Record<string, number>> },
): CampaignIndicators {
  const scheduled = counts.byStatus.AGENDADO ?? 0;
  const attended = counts.byStatus.COMPARECEU ?? 0;
  const noShow = counts.byStatus.FALTOU ?? 0;
  const cancelled = counts.byStatus.CANCELADO ?? 0;
  const booked = scheduled + attended + noShow;
  return {
    totalAgendas: counts.totalAgendas,
    scheduled,
    attended,
    noShow,
    cancelled,
    progress: {
      donors: { goal: goals.goalDonors, value: attended, pct: progressPct(attended, goals.goalDonors) },
      appointments: { goal: goals.goalAppointments, value: booked, pct: progressPct(booked, goals.goalAppointments) },
    },
  };
}

export type CampaignPartnerRef = { id: number; name: string; active: boolean };

export type CampaignAgendaRef = { id: number; slug: string; name: string; status: string };

export type CampaignDto = {
  id: number;
  name: string;
  slug: string;
  campaignCode: string;
  /** LEGADO (compat com o front antigo): código derivado do tipo. Use actionTypeId/actionTypeName. */
  actionType: CampaignActionType;
  actionTypeId: number;
  actionTypeName: string;
  actionTypeDescription: string | null;
  /** Status gravado. */
  status: CampaignStatus;
  /** Status efetivo: ACTIVE/PAUSED com endsOn passado (data local da campanha) aparece como ENDED. */
  effectiveStatus: CampaignStatus;
  description: string | null;
  publicText: string | null;
  startsOn: string;
  endsOn: string;
  timezone: string;
  bookingOpensAt: string | null;
  bookingClosesAt: string | null;
  unitId: number;
  serviceId: number;
  /** Nome atual da unidade ("Unidade removida" se não existe mais). */
  unitName: string;
  /** Nome atual do serviço ("Serviço removido" se não existe mais). */
  serviceName: string;
  locationType: CampaignLocationType;
  addressLine: string | null;
  addressNumber: string | null;
  addressComplement: string | null;
  district: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  locationNotes: string | null;
  goalDonors: number;
  goalBags: number | null;
  goalAppointments: number | null;
  goalFirstTimePct: number | null;
  goalByBloodType: Partial<Record<BloodType, number>> | null;
  minAge: number | null;
  maxAge: number | null;
  acceptsMinors: boolean;
  minWeightKg: number | null;
  /** Prefill dos dados pedidos ao doador (null = padrão da agenda). Só valor inicial: não restringe a agenda. */
  requiredFields: RequiredFields | null;
  priorityBloodTypes: BloodType[];
  audienceKind: CampaignAudienceKind;
  preDonationGuidance: string | null;
  responsibleUserId: number | null;
  partnerId: number | null;
  /** Referência mínima do parceiro vinculado (o cadastro completo vem de /parceiros). */
  partner: CampaignPartnerRef | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  materialUrls: string[];
  internalNotes: string | null;
  budgetPlanned: number | null;
  budgetActual: number | null;
  createdBy: number | null;
  createdAt: string;
  updatedAt: string;
};

/** Item da listagem: o DTO completo + indicadores agregados. */
export type CampaignListItem = CampaignDto & { indicators: CampaignIndicators };

/** Sugestão derivada (nunca gravada) para o formulário de geração de agenda; o front monta o payload e o envia a POST /:id/agenda. */
export type CampaignAgendaPrefill = {
  slug: string;
  name: string;
  description: string | null;
  instructions: string | null;
  unitId: number;
  serviceId: number;
  timezone: string;
  startsOn: string;
  endsOn: string;
  minAge: number | null;
  maxAge: number | null;
  acceptsMinors: boolean;
  /** Dados pedidos ao doador sugeridos (já com a regra de idade: birthDate REQUIRED); null = padrão da agenda. */
  requiredFields: RequiredFields | null;
};

/** GET /campanhas/:id. */
export type CampaignDetail = CampaignListItem & {
  agendas: CampaignAgendaRef[];
  agendaPrefill: CampaignAgendaPrefill;
  /** Metas personalizadas e situações prioritárias (alvo e prioritária só aqui, na gestão). */
  goals: CampaignGoalsDto;
  /** Realizado (COMPARECEU) por opção e situação: só agregados, sem dado pessoal. */
  goalsProgress: GoalsProgress;
};

export type CampaignListResponse = { items: CampaignListItem[]; total: number; page: number; limit: number };

/** Exposto no JSON PÚBLICO da agenda (whitelist: nada de meta, parceiro, orçamento ou notas). */
export type PublicCampaign = { name: string; publicText: string | null; startsOn: string; endsOn: string };
