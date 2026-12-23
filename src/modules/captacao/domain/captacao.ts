// Contratos (zod) do módulo Captação: admin (agenda, regras, bloqueios, questionário) e público (agendamento).
// Os limites numéricos espelham os CHECKs da migration 20261029000001_captacao.
import { z } from "zod";
import { CONFIRMATION_MODES, DONOR_EMAIL_MODES, type DonorEmailMode } from "./captacaoDelivery.ts";
import { EMAIL_TEMPLATE_VARS, HIDDEN_CHARS_RE, LITERAL_URL_RE, unknownVars, type EmailTemplateKind } from "./captacaoEmailTemplate.ts";

// ─── Domínios fechados ──────────────────────────────────────────────────────

export const AGENDA_STATUSES = ["DRAFT", "ACTIVE", "INACTIVE"] as const;
export const RULE_KINDS = ["WEEKLY", "DATE"] as const;
export const QUESTIONNAIRE_STATUSES = ["DRAFT", "PUBLISHED", "ARCHIVED"] as const;
export const QUESTION_TYPES = ["BOOLEAN", "SINGLE_CHOICE", "MULTI_CHOICE", "NUMBER", "TEXT"] as const;
/** O que a regra faz quando casa: tornar o doador inelegível (padrão) ou apenas gerar alerta para a equipe. */
export const RULE_ACTIONS = ["INELIGIBLE", "ALERT"] as const;
export type RuleAction = (typeof RULE_ACTIONS)[number];
export const DEFAULT_RULE_ACTION: RuleAction = "INELIGIBLE";

export const RULE_OPERATORS = ["EQ", "NEQ", "IN", "GT", "GTE", "LT", "LTE"] as const;
/**
 * PENDENTE_CONFIRMACAO: criado pelo público, segura a vaga até o doador clicar no link do e-mail
 * (double opt-in) ou o prazo vencer (=> EXPIRADO, dados apagados). AGENDADO: confirmado.
 */
export const APPOINTMENT_STATUSES = ["PENDENTE_CONFIRMACAO", "AGENDADO", "CANCELADO", "COMPARECEU", "FALTOU", "EXPIRADO"] as const;
/**
 * Status de agendamento ATIVO (o pendente só enquanto não vencer): base do teto por IP, da duplicidade pessoa/dia,
 * do cancelamento em lote por IP e do período da campanha.
 */
export const ACTIVE_BOOKING_STATUSES = ["AGENDADO", "PENDENTE_CONFIRMACAO"] as const;
/**
 * Status que OCUPAM a vaga na grade (disponibilidade, preview, vitrine e POST): os ativos + COMPARECEU (check-in
 * antecipado não devolve o horário). FALTOU, CANCELADO e EXPIRADO liberam.
 */
export const SLOT_OCCUPYING_STATUSES = [...ACTIVE_BOOKING_STATUSES, "COMPARECEU"] as const;

export const isActiveBookingStatus = (status: string): boolean => (ACTIVE_BOOKING_STATUSES as readonly string[]).includes(status);
/**
 * Campos do doador configuráveis por agenda. O nome é sempre obrigatório; o e-mail segue a política de e-mail da
 * agenda (donorEmailMode, shared/captacaoDelivery.ts), por isso não entra em requiredFields.
 */
export const CONFIGURABLE_DONOR_FIELDS = ["phone", "cpf", "birthDate"] as const;
export const FIELD_MODES = ["REQUIRED", "OPTIONAL"] as const;

export type AgendaStatus = (typeof AGENDA_STATUSES)[number];
export type RuleKind = (typeof RULE_KINDS)[number];
export type QuestionType = (typeof QUESTION_TYPES)[number];
export type RuleOperator = (typeof RULE_OPERATORS)[number];
export type AppointmentStatus = (typeof APPOINTMENT_STATUSES)[number];
export type ConfigurableDonorField = (typeof CONFIGURABLE_DONOR_FIELDS)[number];

/** Operadores aceitos por tipo de pergunta (fonte única para validação do admin e avaliação). */
export const OPERATORS_BY_TYPE: Record<QuestionType, readonly RuleOperator[]> = {
  BOOLEAN: ["EQ", "NEQ"],
  SINGLE_CHOICE: ["EQ", "NEQ", "IN"],
  MULTI_CHOICE: ["EQ", "NEQ", "IN"],
  NUMBER: ["EQ", "NEQ", "IN", "GT", "GTE", "LT", "LTE"],
  TEXT: ["EQ", "NEQ", "IN"],
};

export const CHOICE_TYPES: readonly QuestionType[] = ["SINGLE_CHOICE", "MULTI_CHOICE"];

/** Limites do endereço (campanha e parceiro usam os mesmos; espelham os CHECKs das migrations). */
const ADDRESS_LIMITS = { addressLine: 200, addressNumber: 20, addressComplement: 100, district: 100, city: 100 } as const;

export const LIMITS = {
  slotIntervalMinutes: { min: 5, max: 720 },
  maxAdvanceDays: { min: 1, max: 365 },
  /** Máximo de dias por consulta de disponibilidade (preview do admin). */
  availabilityRangeDays: 62,
  /** Máximo de dias por consulta de disponibilidade pública. */
  publicAvailabilityRangeDays: 31,
  textAnswerMax: 500,
  questionsMax: 50,
  optionsMax: 30,
  rulesMax: 100,
  agendaRulesMax: 100,
  bloqueiosMax: 500,
  /** Página máxima da listagem de agendamentos no admin. */
  appointmentsPageMax: 100,
  /** Mínimo de caracteres do aviso de privacidade de uma agenda ACTIVE (LGPD: informação clara e adequada). */
  privacyNoticeMin: 200,
  /** Máximo de agendamentos devolvidos na busca por pessoa (todas as agendas). */
  personSearchMax: 100,
  /** Faixa etária configurável por agenda (espelha captacao_agendas_age_check). */
  age: { min: 0, max: 120 },
  /** Idade da maioridade: abaixo dela exige autorização do responsável. */
  adultAge: 18,
  /** Campanhas (espelham os CHECKs da migration 20261109000001_captacao_campanhas). */
  campaign: {
    name: { min: 2, max: 150 },
    slug: { min: 2, max: 80 },
    code: { min: 3, max: 20 },
    description: 2000,
    publicText: 5000,
    locationNotes: 1000,
    preDonationGuidance: 3000,
    internalNotes: 5000,
    ...ADDRESS_LIMITS,
    url: 500,
    utm: 100,
    materialUrlsMax: 20,
    goalMax: 1_000_000,
    minWeightKgMax: 300,
    budgetMax: 9_999_999_999.99,
    /** Página máxima da listagem de campanhas. */
    pageMax: 100,
  },
  /** Metas personalizadas/situações por campanha (teto de perguntas; o resto dos limites vive em captacaoMetas.GOAL_LIMITS). */
  campaignGoals: { metasMax: 10, situacoesMax: 10 },
  /** Tipos de ação (espelham o CHECK da migration 20261206000001_captacao_tipos_acao). */
  actionType: {
    nome: { min: 2, max: 60 },
    descricao: 300,
  },
  /** Parceiros (espelham os CHECKs da migration 20261110000001_captacao_parceiros). O endereço usa os mesmos limites da campanha. */
  partner: {
    name: { min: 2, max: 120 },
    /** Chave de unicidade do nome (normalizePartnerName): nunca maior que o nome. */
    nameKeyMax: 120,
    cnpjDigits: 14,
    coordinatorName: { min: 2, max: 120 },
    email: 254,
    phone: 30,
    url: 500,
    ...ADDRESS_LIMITS,
    /** Página máxima da listagem de parceiros. */
    pageMax: 100,
  },
} as const;

// ─── Primitivos ─────────────────────────────────────────────────────────────

/**
 * Chave de unicidade de um nome editável (name_key de parceiros e tipos de ação): sem acento, minúsculas, espaços colapsados
 * e aparados. "  Hospital  SÃO Lucas " e "hospital sao lucas" são o MESMO nome. Fonte única: o back grava e compara só por aqui.
 */
export function normalizeNameKey(name: string): string {
  return name
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const KEY_RE = /^[a-z][a-z0-9_]{0,49}$/;

/** "YYYY-MM-DD" que existe no calendário (rejeita 2026-02-30). */
export function isValidDateKey(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Minutos desde 00:00 de um "HH:MM" já validado. */
export function timeToMinutes(time: string): number {
  const [h, m] = time.split(":").map(Number);
  return h * 60 + m;
}

export const onlyDigits = (value: string) => value.replace(/\D/g, "");

const GMAIL_DOMAINS = new Set(["gmail.com", "googlemail.com"]);

/**
 * Forma canônica de um e-mail para IDENTIFICAR a caixa de correio (teto por destinatário e personKey),
 * nunca para enviar: minúsculas; sem o sufixo "+tag" da parte local (vale para todo provedor; quem usa
 * "+" como caractere literal raro perde só a distinção no teto); no Gmail/Googlemail, sem pontos na parte
 * local e domínio unificado em gmail.com. Assim "Maria.Silva+x@googlemail.com" e "mariasilva@gmail.com"
 * contam como o mesmo destinatário. O endereço real de envio continua o digitado.
 */
export function canonicalEmail(email: string): string {
  const value = email.trim().toLowerCase();
  const at = value.lastIndexOf("@");
  if (at <= 0) return value;
  let local = value.slice(0, at);
  let domain = value.slice(at + 1);
  const plus = local.indexOf("+");
  if (plus > 0) local = local.slice(0, plus);
  if (GMAIL_DOMAINS.has(domain)) {
    local = local.replace(/\./g, "") || local;
    domain = "gmail.com";
  }
  return `${local}@${domain}`;
}

/** CPF com dígitos verificadores válidos (aceita com ou sem máscara). */
export function isValidCpf(value: string): boolean {
  const cpf = onlyDigits(value);
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false;
  const digit = (len: number) => {
    let sum = 0;
    for (let i = 0; i < len; i++) sum += Number(cpf[i]) * (len + 1 - i);
    const rest = (sum * 10) % 11;
    return rest === 10 ? 0 : rest;
  };
  return digit(9) === Number(cpf[9]) && digit(10) === Number(cpf[10]);
}

export const TimeSchema = z.string().regex(TIME_RE, "Horário deve estar no formato HH:MM");
export const DateKeySchema = z.string().refine(isValidDateKey, "Data deve estar no formato AAAA-MM-DD");
export const TimeZoneSchema = z.string().min(1).max(64).refine(isValidTimeZone, "Fuso horário inválido");

const positiveInt = z.number().int().min(1);
const intervalSchema = z
  .number()
  .int()
  .min(LIMITS.slotIntervalMinutes.min)
  .max(LIMITS.slotIntervalMinutes.max);
const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();
/** Texto de e-mail opcional: trim, vazio vira null (= usar o texto padrão). */
const emailText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => (v === "" ? null : v))
    .nullable()
    .optional();
/** Controles (CR/LF/NUL...), NEL e separadores de linha Unicode: proibidos no assunto (injeção de cabeçalho). */
// eslint-disable-next-line no-control-regex -- detectar controles é justamente o objetivo
const SUBJECT_CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
export const EMAIL_SUBJECT_MAX = 150;
export const EMAIL_BODY_MAX = 5000;
/** O pedido vai a um endereço NÃO verificado: corpo curto (menos superfície para abuso). */
export const EMAIL_REQUEST_BODY_MAX = 1000;

// ─── Agenda ─────────────────────────────────────────────────────────────────

export const RequiredFieldsSchema = z
  .object({
    phone: z.enum(FIELD_MODES).optional(),
    cpf: z.enum(FIELD_MODES).optional(),
    birthDate: z.enum(FIELD_MODES).optional(),
  })
  .strict();
export type RequiredFields = z.infer<typeof RequiredFieldsSchema>;

const ageSchema = z.number().int().min(LIMITS.age.min).max(LIMITS.age.max);

const AgendaBaseSchema = z.object({
  slug: z.string().trim().min(2).max(80).regex(SLUG_RE, "Use letras minúsculas, números e hífens"),
  name: z.string().trim().min(2).max(120),
  description: optionalText(2000),
  unitId: positiveInt,
  serviceId: positiveInt,
  status: z.enum(AGENDA_STATUSES).default("DRAFT"),
  timezone: TimeZoneSchema.default("America/Sao_Paulo"),
  slotCapacity: positiveInt,
  dailyCapacity: positiveInt.nullable().optional(),
  minAdvanceMinutes: z.number().int().min(0).max(60 * 24 * 60).default(0),
  maxAdvanceDays: z.number().int().min(LIMITS.maxAdvanceDays.min).max(LIMITS.maxAdvanceDays.max).default(30),
  instructions: optionalText(5000),
  requiredFields: RequiredFieldsSchema.default({}),
  minAge: ageSchema.nullable().optional(),
  maxAge: ageSchema.nullable().optional(),
  acceptsMinors: z.boolean().default(false),
  /** Política de e-mail do doador (shared/captacaoDelivery.ts). OFF + EMAIL_CONFIRM é normalizado para NOTIFY_ONLY no service. */
  donorEmailMode: z.enum(DONOR_EMAIL_MODES).default("REQUIRED"),
  confirmationMode: z.enum(CONFIRMATION_MODES).default("EMAIL_CONFIRM"),
  /** Textos do e-mail de pedido de confirmação (variáveis: shared/captacaoEmailTemplate.ts). null = padrão. */
  confirmRequestSubject: emailText(EMAIL_SUBJECT_MAX),
  confirmRequestBody: emailText(EMAIL_REQUEST_BODY_MAX),
  /** Textos do e-mail de agendamento confirmado. null = padrão. */
  confirmedSubject: emailText(EMAIL_SUBJECT_MAX),
  confirmedBody: emailText(EMAIL_BODY_MAX),
});

const EMAIL_TEXT_FIELDS = [
  ["confirmRequestSubject", "confirmRequest", "subject"],
  ["confirmRequestBody", "confirmRequest", "body"],
  ["confirmedSubject", "confirmed", "subject"],
  ["confirmedBody", "confirmed", "body"],
] as const satisfies readonly (readonly [string, EmailTemplateKind, "subject" | "body"])[];

/**
 * Erros no próprio campo: variável fora do conjunto do campo (assunto não aceita {link}), URL literal, caracteres
 * invisíveis/bidi e controles no assunto.
 */
function emailTextRefine(a: Partial<Record<(typeof EMAIL_TEXT_FIELDS)[number][0], string | null>>, ctx: z.RefinementCtx) {
  for (const [field, kind, part] of EMAIL_TEXT_FIELDS) {
    const value = a[field];
    if (!value) continue;
    const allowed = EMAIL_TEMPLATE_VARS[kind][part];
    const isSubject = part === "subject";
    const unknown = unknownVars(value, allowed);
    if (unknown.length) {
      const list = allowed.map((v) => `{${v}}`).join(", ");
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [field],
        message: `Variável não permitida neste e-mail: ${unknown.map((v) => `{${v}}`).join(", ")}. Permitidas: ${list}`,
      });
    }
    if (LITERAL_URL_RE.test(value)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [field],
        message: isSubject
          ? "Não use endereços (http://, www., mailto:, tel:) no texto"
          : "Não use endereços (http://, www., mailto:, tel:) no texto; o único link permitido é {link}",
      });
    }
    if (HIDDEN_CHARS_RE.test(value)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: "O texto não pode ter caracteres invisíveis ou de direção (bidi/largura zero)" });
    }
    if (isSubject && SUBJECT_CONTROL_RE.test(value)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: "O assunto não pode ter quebra de linha nem caracteres de controle" });
    }
  }
}

/**
 * Campos de consentimento que antes eram por agenda e agora são GLOBAIS (Admin > Configurações). Enviá-los
 * na agenda é erro explícito (400), nunca ignorado em silêncio.
 */
export const LEGACY_AGENDA_CONSENT_FIELDS = ["privacyNotice", "healthConsentText", "guardianConsentText", "consentVersion"] as const;
const LEGACY_FIELD_MESSAGE = "Consentimento é global: configure em Admin > Configurações (não é mais por agenda)";

/** Rejeita (com mensagem por campo) os campos de consentimento legados no corpo de criar/atualizar agenda. */
export function legacyConsentFieldErrors(body: unknown): Record<string, string> {
  if (!body || typeof body !== "object") return {};
  const present = LEGACY_AGENDA_CONSENT_FIELDS.filter((f) => Object.prototype.hasOwnProperty.call(body, f));
  return Object.fromEntries(present.map((f) => [f, LEGACY_FIELD_MESSAGE]));
}

const ageRangeRefine = (a: { minAge?: number | null; maxAge?: number | null }) =>
  a.minAge == null || a.maxAge == null || a.minAge <= a.maxAge;
const AGE_RANGE_ISSUE = { message: "Idade mínima deve ser menor ou igual à máxima", path: ["maxAge"] };

export const AgendaInputSchema = AgendaBaseSchema.refine(ageRangeRefine, AGE_RANGE_ISSUE).superRefine(emailTextRefine);
export type AgendaInput = z.infer<typeof AgendaInputSchema>;

/** Sem defaults no patch (campo ausente = não muda); faixa etária final é conferida no service. */
export const AgendaUpdateSchema = AgendaBaseSchema.extend({
  acceptsMinors: z.boolean().optional(),
  donorEmailMode: z.enum(DONOR_EMAIL_MODES).optional(),
  confirmationMode: z.enum(CONFIRMATION_MODES).optional(),
})
  .partial()
  .refine(ageRangeRefine, AGE_RANGE_ISSUE)
  .superRefine(emailTextRefine);
export type AgendaUpdate = z.infer<typeof AgendaUpdateSchema>;

/**
 * Agenda ACTIVE exige aviso de privacidade com ao menos LIMITS.privacyNoticeMin caracteres (avaliado no
 * estado FINAL: patch mesclado com o atual). Devolve a mensagem de erro do campo, ou null se ok.
 */
export function privacyNoticeError(status: string, privacyNotice: string | null | undefined): string | null {
  if (status !== "ACTIVE") return null;
  const length = privacyNotice?.trim().length ?? 0;
  if (length >= LIMITS.privacyNoticeMin) return null;
  return length === 0
    ? "Agenda ativa exige o aviso de privacidade global (Admin > Configurações)"
    : `Aviso de privacidade deve ter ao menos ${LIMITS.privacyNoticeMin} caracteres`;
}

/** Aviso presente (não vazio): condição mínima para a agenda ser oferecida ao público. */
export const hasPrivacyNotice = (privacyNotice: string | null | undefined) => (privacyNotice?.trim().length ?? 0) > 0;
/** Texto não vazio (consentimento de saúde / autorização do responsável). */
export const hasText = hasPrivacyNotice;

// ─── Faixa etária / menores ─────────────────────────────────────────────────

export type AgePolicy = { minAge: number | null; maxAge: number | null; acceptsMinors: boolean };

/** Política de idade a partir de uma agenda (campos ausentes = sem limite / não aceita menores). */
export function agendaAgePolicy(agenda: { minAge?: number | null; maxAge?: number | null; acceptsMinors?: boolean | null }): AgePolicy {
  return { minAge: agenda.minAge ?? null, maxAge: agenda.maxAge ?? null, acceptsMinors: agenda.acceptsMinors === true };
}

/** Agenda aceita menores de 18: explicitamente ou por minAge < 18. */
export const allowsMinors = (a: AgePolicy) => a.acceptsMinors || (a.minAge != null && a.minAge < LIMITS.adultAge);

/** Há política de idade (exige data de nascimento): algum limite ou aceite de menores. */
export const hasAgePolicy = (a: AgePolicy) => a.minAge != null || a.maxAge != null || a.acceptsMinors;

/**
 * Faixa efetiva. Sem aceitar menores, o mínimo é 18 (menor precisa ser aceito explicitamente);
 * aceitando, o mínimo é minAge (ou 0).
 */
export function effectiveAgeRange(a: AgePolicy): { min: number; max: number | null } {
  return { min: allowsMinors(a) ? (a.minAge ?? 0) : (a.minAge ?? LIMITS.adultAge), max: a.maxAge };
}

/** Idade em anos completos em `onDate` (ambos "YYYY-MM-DD"); aniversário de 29/02 conta em 01/03. */
export function ageOn(birthDate: string, onDate: string): number {
  const [by, bmd] = [Number(birthDate.slice(0, 4)), birthDate.slice(5)];
  const [oy, omd] = [Number(onDate.slice(0, 4)), onDate.slice(5)];
  return oy - by - (omd < bmd ? 1 : 0);
}

/**
 * Campos do doador efetivos: com política de idade, a data de nascimento é sempre REQUIRED (não pode
 * ser "não pedir" nem opcional), qualquer que seja o configurado.
 */
export function effectiveRequiredFields(requiredFields: RequiredFields, policy: AgePolicy): RequiredFields {
  return hasAgePolicy(policy) ? { ...requiredFields, birthDate: "REQUIRED" } : requiredFields;
}

/**
 * Textos de consentimento obrigatórios no estado final de uma agenda ACTIVE (mensagens por campo):
 * saúde quando há questionário publicado; responsável quando aceita menores.
 */
export function consentTextErrors(a: {
  status: string;
  publishedQuestionnaireId: number | null;
  healthConsentText: string | null | undefined;
  guardianConsentText: string | null | undefined;
} & AgePolicy): Record<string, string> {
  const errors: Record<string, string> = {};
  if (a.status !== "ACTIVE") return errors;
  if (a.publishedQuestionnaireId != null && !hasText(a.healthConsentText)) {
    errors.healthConsentText = "Agenda ativa com questionário exige o consentimento de dados de saúde global (Admin > Configurações)";
  }
  if (allowsMinors(a) && !hasText(a.guardianConsentText)) {
    errors.guardianConsentText = "Agenda que aceita menores exige a autorização do responsável global (Admin > Configurações)";
  }
  return errors;
}

/**
 * Cláusula SUGERIDA para o texto de consentimento de saúde GLOBAL quando a campanha faz perguntas (metas/situações): o texto
 * aprovado pelo jurídico deve citar as perguntas da campanha. O texto vigente é imutável (versão nova via Admin > Configurações
 * ou `captacao:consent-seed`); o código só confere a presença da citação e avisa, nunca altera o texto aprovado.
 */
export const HEALTH_CONSENT_CAMPAIGN_CLAUSE =
  "Também podemos fazer perguntas da campanha (ex.: situação e tipo sanguíneo), usadas apenas em contagem agregada, sem identificar você. Responder é opcional: você pode escolher \"Prefiro não informar\".";

/** O texto de saúde cita as "perguntas da campanha"? (sem acento/caixa; conferência de presença, não de conteúdo jurídico). */
export const healthTextCoversCampaignQuestions = (text: string | null | undefined): boolean =>
  text != null && normalizeNameKey(text).includes("perguntas da campanha");

// ─── Consentimento global (Admin > Configurações) ───────────────────────────

/** Teto de cada texto global (espelha captacao_global_consent_versions_sha_check). */
export const GLOBAL_CONSENT_TEXT_MAX = 20000;

/** Texto global: SEM trim/normalização (o sha256 da prova é do texto exato); só vazio/branco vira null. */
export const normalizeGlobalConsentText = (text: string | null | undefined): string | null =>
  text == null || text.trim().length === 0 ? null : text;

const globalConsentText = z.string().max(GLOBAL_CONSENT_TEXT_MAX).nullable();

/** Mínimo (sem contar espaços nas pontas) de saúde/responsável quando preenchidos: barra texto-lixo ("ok", ".") como prova. */
export const GLOBAL_CONSENT_OPTIONAL_TEXT_MIN = 20;
/** Teto da referência de aprovação (ticket/data do jurídico) gravada na auditoria. */
export const APPROVAL_REF_MAX = 200;

/** Saúde/responsável: vazio/branco/null = sem texto; preenchido => mínimo de GLOBAL_CONSENT_OPTIONAL_TEXT_MIN. */
const optionalGlobalConsentText = globalConsentText.refine(
  (t) => t == null || t.trim().length === 0 || t.trim().length >= GLOBAL_CONSENT_OPTIONAL_TEXT_MIN,
  { message: `Texto muito curto (mínimo ${GLOBAL_CONSENT_OPTIONAL_TEXT_MIN} caracteres)` },
);

/**
 * PUT /consent-config. Substituição completa dos três textos (null/vazio = sem texto) + `ifVersion` (versão
 * global que o cliente viu; null se o global ainda está vazio). O cliente NUNCA envia a versão nova: o servidor a gera.
 */
export const GlobalConsentPutSchema = z
  .object({
    privacyNotice: globalConsentText,
    healthConsentText: optionalGlobalConsentText,
    guardianConsentText: optionalGlobalConsentText,
    ifVersion: z.string().min(1).max(40).nullable(),
    /** Referência da aprovação jurídica (ticket/data). Opcional; vai para a auditoria (nunca o texto). */
    approvalRef: z.string().max(APPROVAL_REF_MAX).optional(),
  })
  .strict();
export type GlobalConsentPut = z.infer<typeof GlobalConsentPutSchema>;

// ─── Regras de atendimento ──────────────────────────────────────────────────

const ruleOverrides = {
  startTime: TimeSchema,
  endTime: TimeSchema,
  /** Obrigatório: o intervalo de bloco vive só na regra (a agenda não tem intervalo próprio). */
  slotIntervalMinutes: intervalSchema,
  slotCapacity: positiveInt.nullable().optional(),
  dailyCapacity: positiveInt.nullable().optional(),
};

export const AgendaRegraSchema = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("WEEKLY"), weekday: z.number().int().min(0).max(6), ...ruleOverrides }),
    z.object({ kind: z.literal("DATE"), date: DateKeySchema, ...ruleOverrides }),
  ])
  .refine((r) => r.startTime < r.endTime, { message: "Início deve ser antes do fim", path: ["endTime"] });
export type AgendaRegraInput = z.infer<typeof AgendaRegraSchema>;

type TimeRange = { startTime?: string; endTime?: string };
const overlaps = (a: TimeRange, b: TimeRange) => a.startTime! < b.endTime! && b.startTime! < a.endTime!;

/** PUT /agendas/:id/regras: substitui o conjunto inteiro. Janelas do mesmo dia não podem se sobrepor. */
export const AgendaRegrasPutSchema = z
  .object({ regras: z.array(AgendaRegraSchema).max(LIMITS.agendaRulesMax) })
  .superRefine(({ regras }, ctx) => {
    regras.forEach((r, i) => {
      for (let j = 0; j < i; j++) {
        const o = regras[j];
        const sameDay =
          r.kind === o.kind &&
          (r.kind === "WEEKLY" ? r.weekday === (o as typeof r).weekday : r.date === (o as typeof r).date);
        if (sameDay && overlaps(r, o)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["regras", i], message: "Janela sobreposta a outra do mesmo dia" });
          return;
        }
      }
    });
  });

// ─── Bloqueios ──────────────────────────────────────────────────────────────

export const BloqueioSchema = z
  .object({
    date: DateKeySchema,
    startTime: TimeSchema.nullable().optional(),
    endTime: TimeSchema.nullable().optional(),
    reason: optionalText(200),
  })
  .superRefine((b, ctx) => {
    const hasStart = b.startTime != null;
    const hasEnd = b.endTime != null;
    if (hasStart !== hasEnd) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [hasStart ? "endTime" : "startTime"], message: "Informe início e fim, ou nenhum (dia inteiro)" });
    } else if (hasStart && b.startTime! >= b.endTime!) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["endTime"], message: "Início deve ser antes do fim" });
    }
  });
export type BloqueioInput = z.infer<typeof BloqueioSchema>;

/** PUT /agendas/:id/bloqueios: substitui o conjunto inteiro. */
export const BloqueiosPutSchema = z.object({ bloqueios: z.array(BloqueioSchema).max(LIMITS.bloqueiosMax) });

// ─── Questionário ───────────────────────────────────────────────────────────

export const OpcaoSchema = z.object({
  value: z.string().trim().min(1).max(100),
  label: z.string().trim().min(1).max(200),
});

export const PerguntaSchema = z.object({
  key: z.string().regex(KEY_RE, "Chave: minúsculas, números e _ (começando por letra)"),
  text: z.string().trim().min(1).max(500),
  helpText: optionalText(1000),
  type: z.enum(QUESTION_TYPES),
  required: z.boolean().default(true),
  opcoes: z.array(OpcaoSchema).max(LIMITS.optionsMax).default([]),
});
export type PerguntaInput = z.infer<typeof PerguntaSchema>;

const ruleScalar = z.union([z.string().max(LIMITS.textAnswerMax), z.number().finite(), z.boolean()]);

export const RegraInelegibilidadeSchema = z.object({
  perguntaKey: z.string().regex(KEY_RE),
  operator: z.enum(RULE_OPERATORS),
  value: z.union([ruleScalar, z.array(z.union([z.string().max(LIMITS.textAnswerMax), z.number().finite()])).min(1).max(LIMITS.optionsMax)]),
  description: optionalText(300),
  /** Omitido = INELIGIBLE (contrato anterior). */
  action: z.enum(RULE_ACTIONS).default(DEFAULT_RULE_ACTION),
});
export type RegraInelegibilidadeInput = z.infer<typeof RegraInelegibilidadeSchema>;

/** Valor de regra compatível com o tipo da pergunta e o operador (ex.: GT só em NUMBER, IN exige lista). */
function ruleValueError(type: QuestionType, operator: RuleOperator, value: unknown, options: Set<string>): string | null {
  if (!OPERATORS_BY_TYPE[type].includes(operator)) return `Operador ${operator} não se aplica a ${type}`;
  const isList = Array.isArray(value);
  if ((operator === "IN") !== isList) return operator === "IN" ? "IN exige uma lista de valores" : "Valor deve ser único (não lista)";
  const items = (isList ? value : [value]) as unknown[];
  for (const item of items) {
    if (type === "BOOLEAN" && typeof item !== "boolean") return "Valor deve ser verdadeiro/falso";
    if (type === "NUMBER" && typeof item !== "number") return "Valor deve ser numérico";
    if ((type === "TEXT" || CHOICE_TYPES.includes(type)) && typeof item !== "string") return "Valor deve ser texto";
    if (CHOICE_TYPES.includes(type) && !options.has(item as string)) return `Valor "${String(item)}" não é uma opção da pergunta`;
  }
  return null;
}

/** PUT /agendas/:id/questionario (rascunho). Regras referenciam perguntas pela `key`. */
export const QuestionarioInputSchema = z
  .object({
    title: optionalText(200),
    perguntas: z.array(PerguntaSchema).min(1).max(LIMITS.questionsMax),
    regras: z.array(RegraInelegibilidadeSchema).max(LIMITS.rulesMax).default([]),
  })
  .superRefine((q, ctx) => {
    const byKey = new Map<string, PerguntaInput>();
    q.perguntas.forEach((p, i) => {
      if (byKey.has(p.key)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["perguntas", i, "key"], message: "Chave repetida" });
      byKey.set(p.key, p);
      const isChoice = CHOICE_TYPES.includes(p.type);
      if (isChoice && p.opcoes.length < 2) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["perguntas", i, "opcoes"], message: "Perguntas de escolha exigem ao menos 2 opções" });
      }
      if (!isChoice && p.opcoes.length > 0) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["perguntas", i, "opcoes"], message: "Somente perguntas de escolha têm opções" });
      }
      const values = p.opcoes.map((o) => o.value);
      if (new Set(values).size !== values.length) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["perguntas", i, "opcoes"], message: "Valores de opção repetidos" });
      }
    });
    q.regras.forEach((r, i) => {
      const p = byKey.get(r.perguntaKey);
      if (!p) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["regras", i, "perguntaKey"], message: "Pergunta inexistente" });
        return;
      }
      const err = ruleValueError(p.type, r.operator, r.value, new Set(p.opcoes.map((o) => o.value)));
      if (err) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["regras", i, "value"], message: err });
    });
  });
export type QuestionarioInput = z.infer<typeof QuestionarioInputSchema>;

// ─── Público: disponibilidade e agendamento ─────────────────────────────────

/** Valida `from <= to` e o tamanho máximo (em dias, inclusive) do intervalo; compartilhado por disponibilidade e calendário. */
const dateRangeRefiner =
  (maxDays: number) =>
  ({ from, to }: { from: string; to: string }, ctx: z.RefinementCtx) => {
    if (to < from) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["to"], message: "Fim antes do início" });
      return;
    }
    const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
    if (days > maxDays) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["to"], message: `Intervalo máximo de ${maxDays} dias` });
    }
  };

const availabilityQuerySchema = (maxDays: number) =>
  z.object({ from: DateKeySchema, to: DateKeySchema }).superRefine(dateRangeRefiner(maxDays));

/** Preview do admin (até LIMITS.availabilityRangeDays dias). */
export const AvailabilityQuerySchema = availabilityQuerySchema(LIMITS.availabilityRangeDays);
/** Disponibilidade pública: intervalo menor (cada consulta anônima custa uma leitura do dia inteiro). */
export const PublicAvailabilityQuerySchema = availabilityQuerySchema(LIMITS.publicAvailabilityRangeDays);

/** Tamanho máximo de um token do Turnstile (limite documentado pelo provedor). */
export const CAPTCHA_TOKEN_MAX = 2048;

export const EmailSchema = z.string().trim().toLowerCase().max(254).email("E-mail inválido");

/** Telefone do doador: aceita máscara (parênteses, espaço, hífen, +55), guarda só os dígitos (10 a 13: DDD + número, com ou sem DDI). */
export const DonorPhoneSchema = z
  .string()
  .trim()
  .transform(onlyDigits)
  .refine((d) => d.length >= 10 && d.length <= 13, "Telefone inválido");

const donorFieldSchemas = {
  phone: DonorPhoneSchema,
  cpf: z.string().trim().refine(isValidCpf, "CPF inválido").transform(onlyDigits),
  birthDate: DateKeySchema.refine((d) => {
    const year = Number(d.slice(0, 4));
    return d <= new Date().toISOString().slice(0, 10) && year >= new Date().getUTCFullYear() - 130;
  }, "Data de nascimento inválida"),
} satisfies Record<ConfigurableDonorField, z.ZodTypeAny>;

/**
 * Nome do doador: letras Unicode (com marcas/acentos), espaço, apóstrofo, ponto e hífen; 2 a 120.
 * Sem dígitos, "/", ":" ou "@": o nome vai no e-mail e não pode carregar URL/e-mail (phishing via
 * confirmação enviada para terceiro).
 */
const DONOR_NAME_RE = /^[\p{L}\p{M}' .\-’]+$/u;
export const DonorNameSchema = z
  .string()
  .trim()
  .min(2)
  .max(120)
  .regex(DONOR_NAME_RE, "Nome deve conter só letras, espaços, apóstrofo, ponto ou hífen")
  .refine((v) => /\p{L}/u.test(v), "Nome deve conter letras");

/** E-mail conforme o modo: REQUIRED obrigatório; OPTIONAL aceita vazio/ausente; OFF não existe (a chave é rejeitada). */
function donorEmailSchema(mode: DonorEmailMode): z.ZodTypeAny | null {
  if (mode === "OFF") return null;
  return mode === "REQUIRED" ? EmailSchema : z.preprocess((v) => (v === "" || v === null ? undefined : v), EmailSchema.optional());
}

/**
 * Schema do doador conforme os campos que a agenda pede. Campo não pedido é rejeitado (`strict`):
 * a API não recebe dado pessoal que a agenda não usa (minimização LGPD). Identidade: precisa haver ao menos
 * CPF, e-mail ou telefone (a personKey nasce de um deles).
 */
export function buildDonorSchema(requiredFields: RequiredFields, emailMode: DonorEmailMode = "REQUIRED") {
  const shape: Record<string, z.ZodTypeAny> = { name: DonorNameSchema };
  const email = donorEmailSchema(emailMode);
  if (email) shape.email = email;
  for (const field of CONFIGURABLE_DONOR_FIELDS) {
    const mode = requiredFields[field];
    if (!mode) continue;
    const base = donorFieldSchemas[field];
    shape[field] =
      mode === "REQUIRED"
        ? base
        : z.preprocess((v) => (v === "" || v === null ? undefined : v), base.optional());
  }
  return z
    .object(shape)
    .strict()
    .refine((d) => Boolean(d.cpf || d.email || d.phone), { message: "Informe CPF, e-mail ou telefone", path: ["cpf"] });
}

/** Resposta crua do questionário; tipo/opções/obrigatoriedade são validados em services/captacaoEligibility. */
export const AnswerValueSchema = z.union([
  z.string().max(LIMITS.textAnswerMax),
  z.number().finite(),
  z.boolean(),
  z.array(z.string().max(100)).max(LIMITS.optionsMax),
  z.null(),
]);
export type AnswerValue = z.infer<typeof AnswerValueSchema>;

/** `campaignAnswers` do POST público: meta -> id da opção escolhida; situação -> marcada (true) ou não. Valor é validado contra as perguntas em captacaoMetas. */
export const CampaignAnswersSchema = z
  .object({
    metas: z.record(z.string().regex(/^\d{1,9}$/), z.number().int().min(1).max(2_147_483_647)).default({}),
    situacoes: z.record(z.string().regex(/^\d{1,9}$/), z.boolean()).default({}),
  })
  .refine(
    (a) => Object.keys(a.metas).length <= LIMITS.campaignGoals.metasMax && Object.keys(a.situacoes).length <= LIMITS.campaignGoals.situacoesMax,
    "Respostas demais",
  );

export type PublicAppointmentOptions = {
  /** Agenda com questionário publicado: exige `healthConsent: true` (consentimento específico de saúde). */
  requiresHealthConsent?: boolean;
  /** Política de e-mail da agenda (padrão REQUIRED). OFF: a chave `donor.email` é rejeitada. */
  donorEmailMode?: DonorEmailMode;
};

/** Teto do `convocacaoToken` no corpo (o token tem 43 caracteres; folga sem aceitar corpo arbitrário). */
export const CONVOCACAO_TOKEN_MAX = 128;

/**
 * POST /agendas/:slug/agendamentos. `contact_ref` (e o legado `website`) é o honeypot (humanos deixam vazio).
 * `guardianConsent` só é exigido (no service) quando o doador tem menos de 18 anos no dia do horário.
 */
export function buildPublicAppointmentSchema(requiredFields: RequiredFields, opts: PublicAppointmentOptions = {}) {
  return z.object({
    slotStart: z.string().datetime({ offset: true }),
    donor: buildDonorSchema(requiredFields, opts.donorEmailMode),
    answers: z
      .record(z.string().max(50), AnswerValueSchema)
      .refine((a) => Object.keys(a).length <= LIMITS.questionsMax, "Respostas demais")
      .default({}),
    /** Respostas às perguntas de meta/situação da campanha (só existem em agenda de campanha; ver captacaoMetas). */
    campaignAnswers: CampaignAnswersSchema.optional(),
    consent: z.literal(true, { errorMap: () => ({ message: "É necessário aceitar o aviso de privacidade" }) }),
    consentVersion: z.string().trim().min(1).max(40),
    healthConsent: opts.requiresHealthConsent
      ? z.literal(true, { errorMap: () => ({ message: "É necessário consentir com o uso dos dados de saúde" }) })
      : z.boolean().optional(),
    guardianConsent: z.boolean().optional(),
    /**
     * Cadastro de doador reutilizável (opt-in, caixa desmarcada). Só vale com o recurso ligado (donorProfileEnabled
     * na agenda pública), CPF + e-mail informados e doador adulto; fora disso o service rejeita/ignora.
     */
    saveProfile: z.boolean().optional(),
    /** Honeypot atual (nome não óbvio, resistente a autofill). */
    contact_ref: z.string().max(200).optional(),
    /** Honeypot legado, aceito por compatibilidade por uma versão; removê-lo depois. */
    website: z.string().max(200).optional(),
    /** Token do Cloudflare Turnstile; exigido (no service) só nos modos sem confirmação por e-mail. Nunca gravado. */
    captchaToken: z.string().max(CAPTCHA_TOKEN_MAX).optional(),
    /**
     * Token do link da convocação por WhatsApp (`cv`), só quando o agendamento vem desse link: marca o link como usado na mesma transação
     * (o prefill deixa de responder). Opcional; inválido/vencido/já usado é ignorado (nunca barra o agendamento). Nunca gravado em claro.
     */
    convocacaoToken: z.string().max(CONVOCACAO_TOKEN_MAX).optional(),
  });
}
export type PublicAppointmentInput = z.infer<ReturnType<typeof buildPublicAppointmentSchema>>;

// ─── Cadastro de doador reutilizável ────────────────────────────────────────

const cpfField = z.string().trim().refine(isValidCpf, "CPF inválido").transform(onlyDigits);
const donorCodeField = z.string().trim().regex(/^\d{6}$/, "Código deve ter 6 dígitos");
export const DONOR_CODE_PURPOSES = ["PREFILL", "ERASE"] as const;

/** POST /doadores/codigo: SEMPRE 202 `{ ok: true }` (exista ou não cadastro). */
export const DonorCodeRequestSchema = z
  .object({
    cpf: cpfField,
    email: EmailSchema,
    purpose: z.enum(DONOR_CODE_PURPOSES),
    captchaToken: z.string().max(CAPTCHA_TOKEN_MAX).optional(),
  })
  .strict();
/** `Required` porque o tsconfig (strict: false) faz o zod inferir tudo como opcional. */
export type DonorCodeRequestInput = Required<Omit<z.infer<typeof DonorCodeRequestSchema>, "captchaToken">> & { captchaToken?: string };

/** POST /doadores/verificar e /doadores/excluir. */
export const DonorCodeVerifySchema = z.object({ cpf: cpfField, email: EmailSchema, code: donorCodeField }).strict();
export type DonorCodeVerifyInput = Required<z.infer<typeof DonorCodeVerifySchema>>;

/** Admin: cadastro de doador pelo par CPF + e-mail (no corpo, nunca na URL). */
export const DonorProfileLookupSchema = z.object({ cpf: cpfField, email: EmailSchema }).strict();
export type DonorProfileLookupInput = Required<z.infer<typeof DonorProfileLookupSchema>>;

// ─── Admin: agendamentos ────────────────────────────────────────────────────

export const queryInt = (min: number, max: number, fallback: number) =>
  z
    .string()
    .regex(/^\d{1,6}$/, "Deve ser um inteiro")
    .transform(Number)
    .pipe(z.number().int().min(min).max(max))
    .optional()
    .transform((v) => v ?? fallback);

/** GET /agendas/:id/agendamentos (query string). */
export const AdminAppointmentsQuerySchema = z
  .object({
    from: DateKeySchema.optional(),
    to: DateKeySchema.optional(),
    status: z.enum(APPOINTMENT_STATUSES).optional(),
    page: queryInt(1, 100_000, 1),
    limit: queryInt(1, LIMITS.appointmentsPageMax, 20),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { message: "Fim antes do início", path: ["to"] });
export type AdminAppointmentsQuery = z.infer<typeof AdminAppointmentsQuerySchema>;

export const queryId = z
  .string()
  .regex(/^\d{1,9}$/, "Deve ser um inteiro")
  .transform(Number)
  .pipe(z.number().int().min(1))
  .optional();

/** Fuso usado para "hoje" quando `date` é omitido em GET /agendamentos (o dia de cada agenda já vem em `slotDate`). */
export const DAY_APPOINTMENTS_DEFAULT_TZ = "America/Sao_Paulo";

/** Teto de `page` no endpoint do dia (limita o OFFSET). */
export const DAY_APPOINTMENTS_PAGE_MAX = 1000;
/** Busca por nome: mínimo de caracteres (evita varredura com termos curtos). */
export const DAY_SEARCH_NAME_MIN = 3;

const dayFilters = {
  date: DateKeySchema.optional(),
  status: z.enum(APPOINTMENT_STATUSES).optional(),
};

/**
 * GET /agendamentos (query string): agendamentos de TODAS as agendas num dia ("Agendados do dia"), só com
 * filtros NÃO sensíveis. `date` omitido = hoje em America/Sao_Paulo. Parâmetro desconhecido (inclusive `q`)
 * => 400: texto de busca (pode ser CPF/e-mail) vai no CORPO de POST /agendamentos/dia/busca, nunca na URL.
 * Resposta: `AdminDayAppointmentsResponse` (mesmo envelope paginado de GET /agendas/:id/agendamentos).
 */
export const AdminDayAppointmentsQuerySchema = z
  .object({
    ...dayFilters,
    unitId: queryId,
    serviceId: queryId,
    page: queryInt(1, DAY_APPOINTMENTS_PAGE_MAX, 1),
    limit: queryInt(1, LIMITS.appointmentsPageMax, 20),
  })
  .strict();
export type AdminDayAppointmentsQuery = z.infer<typeof AdminDayAppointmentsQuerySchema>;

const bodyId = z.number().int().min(1).max(999_999_999).optional();

/**
 * POST /agendamentos/dia/busca (corpo JSON): os mesmos filtros + `q` OBRIGATÓRIO (nome, CPF de 11 dígitos
 * com ou sem máscara, ou e-mail). Nome exige no mínimo DAY_SEARCH_NAME_MIN caracteres (checado no service,
 * após classificar o termo). Mesma resposta de GET /agendamentos.
 */
export const AdminDayAppointmentsSearchSchema = z
  .object({
    ...dayFilters,
    unitId: bodyId,
    serviceId: bodyId,
    q: z.string().trim().min(1, "Informe o termo de busca").max(100, "Busca muito longa"),
    page: z.number().int().min(1).max(DAY_APPOINTMENTS_PAGE_MAX).default(1),
    limit: z.number().int().min(1).max(LIMITS.appointmentsPageMax).default(20),
  })
  .strict();
export type AdminDayAppointmentsSearch = z.infer<typeof AdminDayAppointmentsSearchSchema>;

/** Item da listagem do admin (CPF mascarado; sem respostas do questionário). */
export type AppointmentListItem = {
  id: number;
  agendaId: number;
  slotStart: string;
  slotDate: string;
  status: (typeof APPOINTMENT_STATUSES)[number];
  donorName: string;
  donorEmail: string | null;
  donorPhone: string | null;
  donorCpf: string | null;
  createdAt: string;
  confirmExpiresAt: string | null;
  confirmedAt: string | null;
  cancelledAt: string | null;
  anonymized: boolean;
};

/**
 * Item de GET /agendamentos e POST /agendamentos/dia/busca (minimização LGPD: SEM e-mail e telefone, que
 * só a gestão vê no detalhe/lista por agenda): a listagem por agenda + a identificação da agenda.
 */
export type AdminDayAppointmentItem = Omit<AppointmentListItem, "donorEmail" | "donorPhone"> & {
  /** Alertas de triagem (regras com ação "gerar alerta" que casaram); vazio = nenhum. */
  triageAlerts: string[];
  agendaName: string;
  agendaTimezone: string;
  unitId: number;
  serviceId: number;
};

export type AdminDayAppointmentsResponse = {
  items: AdminDayAppointmentItem[];
  total: number;
  page: number;
  limit: number;
};

/** Calendário (só Gestão): intervalo máximo do resumo (dias, inclusive), da lista de itens e teto de itens por resposta. */
export const CALENDAR_SUMMARY_MAX_DAYS = 42;
export const CALENDAR_ITEMS_MAX_DAYS = 8;
export const CALENDAR_ITEMS_MAX = 1000;

const calendarRange = {
  from: DateKeySchema,
  to: DateKeySchema,
  unitId: queryId,
  serviceId: queryId,
};

/**
 * GET /agendamentos/calendario/resumo (query string, só Gestão): contagem por dia e status, intervalo de até
 * CALENDAR_SUMMARY_MAX_DAYS dias. `from` e `to` obrigatórios; parâmetro desconhecido => 400.
 * Resposta: `AdminCalendarSummaryResponse`.
 */
export const AdminCalendarSummaryQuerySchema = z
  .object(calendarRange)
  .strict()
  .superRefine(dateRangeRefiner(CALENDAR_SUMMARY_MAX_DAYS));
export type AdminCalendarSummaryQuery = z.infer<typeof AdminCalendarSummaryQuerySchema>;

/**
 * GET /agendamentos/calendario/itens (query string, só Gestão): itens do intervalo (até CALENDAR_ITEMS_MAX_DAYS
 * dias), ordenados por slotStart,id, no máximo CALENDAR_ITEMS_MAX. Resposta: `AdminCalendarItemsResponse`.
 */
export const AdminCalendarItemsQuerySchema = z
  .object({ ...calendarRange, status: dayFilters.status })
  .strict()
  .superRefine(dateRangeRefiner(CALENDAR_ITEMS_MAX_DAYS));
export type AdminCalendarItemsQuery = z.infer<typeof AdminCalendarItemsQuerySchema>;

/** Dia do resumo: `counts` só traz os status com ao menos 1 agendamento (status mostrado: pendente vencido = EXPIRADO). */
export type AdminCalendarSummaryDay = {
  date: string;
  total: number;
  counts: Partial<Record<(typeof APPOINTMENT_STATUSES)[number], number>>;
};
export type AdminCalendarSummaryResponse = { from: string; to: string; days: AdminCalendarSummaryDay[] };
export type AdminCalendarItemsResponse = { from: string; to: string; items: AdminDayAppointmentItem[]; truncated: boolean };

/** PATCH /agendamentos/:id/status: presença. Cancelamento tem endpoint próprio (enfileira e-mail). */
export const ATTENDANCE_STATUSES = ["COMPARECEU", "FALTOU"] as const;
export const AppointmentStatusPatchSchema = z.object({ status: z.enum(ATTENDANCE_STATUSES) });

/** Senha emitida no check-in (COMPARECEU): prioritária do tipo "Agendado", no serviço da agenda. Sem dado pessoal. */
export const AttendanceTicketSchema = z.object({
  id: z.number().int(),
  ticketNumber: z.string(),
  isPriority: z.boolean(),
  priorityType: z.string().nullable(),
  serviceName: z.string(),
});
export type AttendanceTicket = z.infer<typeof AttendanceTicketSchema>;
/** Resposta do PATCH /agendamentos/:id/status. `ticket` só vem em COMPARECEU. */
export const AttendanceResultSchema = z.object({
  id: z.number().int(),
  status: z.enum(ATTENDANCE_STATUSES),
  ticket: AttendanceTicketSchema.optional(),
});
export type AttendanceResult = z.infer<typeof AttendanceResultSchema>;

/**
 * POST /agendamentos/busca (admin): titular por CPF OU e-mail (no corpo, nunca na URL/log).
 * O filtro usa a personKey (HMAC) calculada com o mesmo hasher do agendamento.
 */
export const PersonSearchSchema = z
  .object({
    cpf: z.string().trim().refine(isValidCpf, "CPF inválido").transform(onlyDigits).optional(),
    email: EmailSchema.optional(),
  })
  .strict()
  .refine((v) => (v.cpf === undefined) !== (v.email === undefined), { message: "Informe CPF ou e-mail (um dos dois)", path: ["cpf"] });
export type PersonSearchInput = z.infer<typeof PersonSearchSchema>;

/** CPF mascarado para listagens (LGPD): só os 6 dígitos centrais ficam visíveis. */
export function maskCpf(value: string | null | undefined): string | null {
  const d = value ? onlyDigits(value) : "";
  if (d.length !== 11) return d ? "***" : null;
  return `***.${d.slice(3, 6)}.${d.slice(6, 9)}-**`;
}

/** Converte erros do zod em `{ campo: mensagem }` (formato `fields` das respostas 400). */
export function zodFieldErrors(error: z.ZodError): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const issue of error.issues) {
    const path = issue.path.join(".") || "_";
    if (!fields[path]) fields[path] = issue.message;
  }
  return fields;
}
