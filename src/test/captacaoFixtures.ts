import { createHash } from "crypto";

/** Fixtures compartilhadas dos testes da Captação (linhas no formato do Prisma). */

/** Segunda, 02/11/2026 09:00 em São Paulo (UTC-3, sem horário de verão). */
export const NOW = new Date("2026-11-02T12:00:00.000Z");
/** Terça, 03/11/2026 09:00 local. */
export const SLOT = "2026-11-03T12:00:00.000Z";
export const SLOT_2 = "2026-11-03T12:30:00.000Z";
export const SLOT_3 = "2026-11-03T13:00:00.000Z";

export const PEPPER = "p".repeat(40);

/** Aviso de privacidade com o mínimo exigido para agenda ACTIVE (LIMITS.privacyNoticeMin = 200). */
export const PRIVACY_NOTICE =
  "Aviso de privacidade: seus dados (nome, e-mail e respostas da triagem) são usados só para agendar e " +
  "preparar o atendimento, pela instituição controladora, com base no seu consentimento. Respostas são " +
  "apagadas poucos dias após o horário e o cadastro é anonimizado em 90 dias. Você pode cancelar ou excluir.";

/** Consentimento específico de dados de saúde (exigido em agenda ACTIVE com questionário publicado). */
export const HEALTH_CONSENT_TEXT =
  "Autorizo o uso das minhas respostas de saúde da triagem só para avaliar se posso doar e preparar o atendimento.";
export const GUARDIAN_CONSENT_TEXT = "Declaro ser o responsável legal e autorizo o agendamento do menor.";

/** Versão global vigente nos testes (o consentimento é global: Admin > Configurações). */
export const GLOBAL_VERSION = "G-1";
export const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

export type GlobalConsentTexts = { PRIVACY?: string | null; HEALTH?: string | null; GUARDIAN?: string | null };

/** Linhas de captacao_global_consent_versions de uma versão (um tipo por texto não vazio; ids estáveis por tipo). */
export function globalConsentRows(
  version = GLOBAL_VERSION,
  texts: GlobalConsentTexts = { PRIVACY: PRIVACY_NOTICE, HEALTH: HEALTH_CONSENT_TEXT, GUARDIAN: GUARDIAN_CONSENT_TEXT },
) {
  const ids = { PRIVACY: 901, HEALTH: 902, GUARDIAN: 903 } as const;
  return (["PRIVACY", "HEALTH", "GUARDIAN"] as const).flatMap((kind) => {
    const text = texts[kind];
    return text ? [{ id: ids[kind], kind, version, noticeText: text, noticeSha256: sha256Hex(text), createdAt: NOW, createdByUserId: 7 }] : [];
  });
}

export function agendaRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    slug: "doacao-sangue",
    name: "Doação de sangue",
    description: "Agende sua doação",
    unitId: 1,
    serviceId: 2,
    status: "ACTIVE",
    timezone: "America/Sao_Paulo",
    slotCapacity: 2,
    dailyCapacity: null as number | null,
    minAdvanceMinutes: 0,
    maxAdvanceDays: 30,
    instructions: "Traga documento com foto",
    requiredFields: { cpf: "OPTIONAL" },
    publishedQuestionnaireId: 10 as number | null,
    minAge: null as number | null,
    maxAge: null as number | null,
    acceptsMinors: false,
    donorEmailMode: "REQUIRED",
    confirmationMode: "EMAIL_CONFIRM",
    confirmRequestSubject: null as string | null,
    confirmRequestBody: null as string | null,
    confirmedSubject: null as string | null,
    confirmedBody: null as string | null,
    createdAt: NOW,
    updatedAt: NOW,
    regras: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
      id: weekday + 1,
      agendaId: 1,
      kind: "WEEKLY",
      weekday,
      date: null,
      startTime: "08:00",
      endTime: "12:00",
      slotIntervalMinutes: 30,
      slotCapacity: null,
      dailyCapacity: null,
      createdAt: NOW,
      updatedAt: NOW,
    })),
    bloqueios: [] as unknown[],
    ...overrides,
  };
}

/** Política de e-mail do doador por agenda (sobrescritas de agendaRow): cada modo da matriz. */
export const POLICY = {
  emailConfirm: { donorEmailMode: "REQUIRED", confirmationMode: "EMAIL_CONFIRM" },
  notifyRequired: { donorEmailMode: "REQUIRED", confirmationMode: "NOTIFY_ONLY" },
  notifyOptional: { donorEmailMode: "OPTIONAL", confirmationMode: "NOTIFY_ONLY" },
  off: { donorEmailMode: "OFF", confirmationMode: "NOTIFY_ONLY" },
} as const;

/** requiredFields coerentes com a política (sem e-mail obrigatório o CPF é REQUIRED). */
export const CPF_REQUIRED = { cpf: "REQUIRED" } as const;

/** Corpo do POST público sem e-mail (modos OPTIONAL/OFF): identidade pelo CPF. */
export function appointmentBodyNoEmail(overrides: Record<string, unknown> = {}) {
  return appointmentBody({ donor: { name: "Maria Silva", cpf: "52998224725" }, captchaToken: "tok-ok", ...overrides });
}

export function questionarioRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 10,
    agendaId: 1,
    version: 1,
    status: "PUBLISHED",
    title: "Triagem",
    publishedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    perguntas: [
      {
        id: 100,
        questionarioId: 10,
        key: "peso_acima_50",
        text: "Você pesa mais de 50 kg?",
        helpText: null,
        type: "BOOLEAN",
        required: true,
        sortOrder: 0,
        opcoes: [],
      },
    ],
    regras: [{ id: 1, questionarioId: 10, perguntaId: 100, operator: "EQ", value: false, description: "Peso mínimo" }],
    ...overrides,
  };
}

export function appointmentBody(overrides: Record<string, unknown> = {}) {
  return {
    slotStart: SLOT,
    donor: { name: "Maria Silva", email: "maria@example.com" },
    answers: { peso_acima_50: true },
    consent: true,
    healthConsent: true,
    consentVersion: GLOBAL_VERSION,
    ...overrides,
  };
}

/** Linha de captacao_tipos_acao como o Prisma devolve (com _count): o seed "Mutirão" (id 2), ativo. */
export function tipoAcaoRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 2,
    nome: "Mutirão",
    nomeKey: "mutirao",
    descricao: "Esforço concentrado em poucos dias, com mais vagas e equipe reforçada." as string | null,
    ativo: true,
    createdAt: NOW,
    updatedAt: NOW,
    _count: { campanhas: 0 },
    ...overrides,
  };
}

/** Linha de captacao_campanhas como o Prisma devolve (datas @db.Date em meia-noite UTC; Decimal como número). Período: 01/11..30/11/2026. */
export function campanhaRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    name: "Novembro Vermelho",
    slug: "novembro-vermelho",
    campaignCode: "NV-2026",
    actionType: "MUTIRAO",
    actionTypeId: 2,
    tipoAcao: { id: 2, nome: "Mutirão", descricao: "Esforço concentrado em poucos dias, com mais vagas e equipe reforçada." },
    status: "DRAFT",
    description: "Mutirão de doação",
    publicText: "Doe sangue, salve vidas",
    startsOn: new Date("2026-11-01T00:00:00Z"),
    endsOn: new Date("2026-11-30T00:00:00Z"),
    timezone: "America/Sao_Paulo",
    bookingOpensAt: null as Date | null,
    bookingClosesAt: null as Date | null,
    unitId: 1,
    serviceId: 2,
    unit: { name: "Unidade Centro" } as { name: string } | null,
    service: { name: "Coleta" } as { name: string } | null,
    locationType: "UNIDADE_FIXA",
    addressLine: null as string | null,
    addressNumber: null as string | null,
    addressComplement: null as string | null,
    district: null as string | null,
    city: "São Paulo",
    state: "SP",
    zip: null as string | null,
    locationNotes: null as string | null,
    goalDonors: 100,
    goalBags: null as number | null,
    goalAppointments: 200 as number | null,
    goalFirstTimePct: null as number | null,
    goalByBloodType: null as Record<string, number> | null,
    requiredFields: null as Record<string, string> | null,
    minAge: null as number | null,
    maxAge: null as number | null,
    acceptsMinors: false,
    minWeightKg: 50 as number | null,
    priorityBloodTypes: ["O-"],
    audienceKind: "ABERTO",
    preDonationGuidance: "Hidrate-se",
    responsibleUserId: null as number | null,
    partnerId: null as number | null,
    inviteTokenHash: null as string | null,
    inviteShortCode: null as string | null,
    inviteRotatedAt: null as Date | null,
    utmSource: null as string | null,
    utmMedium: null as string | null,
    utmCampaign: null as string | null,
    materialUrls: [] as string[],
    internalNotes: "nota interna",
    budgetPlanned: 1500.5 as number | null,
    budgetActual: null as number | null,
    createdBy: 42 as number | null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

export function parceiroRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 5,
    empresaOperadoraId: 1,
    name: "Hospital São Lucas",
    nameKey: "hospital-sao-lucas",
    logoUrl: "https://cdn.example/logo.png" as string | null,
    cnpj: null as string | null,
    coordinatorName: "Ana Silva" as string | null,
    coordinatorEmail: "ana@example.com" as string | null,
    coordinatorPhone: null as string | null,
    addressLine: null as string | null,
    addressNumber: null as string | null,
    addressComplement: null as string | null,
    district: null as string | null,
    city: null as string | null,
    state: null as string | null,
    zip: null as string | null,
    active: true,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}
