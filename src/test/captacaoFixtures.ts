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
    slotIntervalMinutes: 30,
    slotCapacity: 2,
    dailyCapacity: null as number | null,
    minAdvanceMinutes: 0,
    maxAdvanceDays: 30,
    instructions: "Traga documento com foto",
    requiredFields: { cpf: "OPTIONAL" },
    privacyNotice: PRIVACY_NOTICE,
    consentVersion: "v1",
    publishedQuestionnaireId: 10 as number | null,
    minAge: null as number | null,
    maxAge: null as number | null,
    acceptsMinors: false,
    healthConsentText: HEALTH_CONSENT_TEXT as string | null,
    guardianConsentText: null as string | null,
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
      slotIntervalMinutes: null,
      slotCapacity: null,
      dailyCapacity: null,
      createdAt: NOW,
      updatedAt: NOW,
    })),
    bloqueios: [] as unknown[],
    ...overrides,
  };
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
    consentVersion: "v1",
    ...overrides,
  };
}
