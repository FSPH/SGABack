import { describe, it, expect } from "vitest";
import type { ZodError } from "zod";
import {
  isValidCpf,
  isValidDateKey,
  isValidTimeZone,
  timeToMinutes,
  AgendaInputSchema,
  AgendaUpdateSchema,
  AgendaRegraSchema,
  AgendaRegrasPutSchema,
  BloqueioSchema,
  QuestionarioInputSchema,
  AvailabilityQuerySchema,
  PublicAvailabilityQuerySchema,
  buildDonorSchema,
  canonicalEmail,
  buildPublicAppointmentSchema,
  zodFieldErrors,
  APPOINTMENT_STATUSES,
  AdminAppointmentsQuerySchema,
  ageOn,
  allowsMinors,
  consentTextErrors,
  effectiveAgeRange,
  effectiveRequiredFields,
  hasAgePolicy,
  agendaAgePolicy,
  legacyConsentFieldErrors,
  normalizeGlobalConsentText,
  GlobalConsentPutSchema,
} from "./captacao.ts";

const fieldsOf = (r: { success: boolean; error?: ZodError }) => (r.success ? {} : zodFieldErrors(r.error));

describe("primitivos", () => {
  it("isValidCpf: dígitos verificadores, máscara e sequências repetidas", () => {
    expect(isValidCpf("529.982.247-25")).toBe(true);
    expect(isValidCpf("52998224725")).toBe(true);
    expect(isValidCpf("52998224724")).toBe(false);
    expect(isValidCpf("11111111111")).toBe(false);
    expect(isValidCpf("123")).toBe(false);
    expect(isValidCpf("000.000.001-91")).toBe(true);
    // primeiro dígito verificador com resto 10 -> 0
    expect(isValidCpf("000.000.006-04")).toBe(true);
    expect(isValidCpf("000.000.006-14")).toBe(false);
  });

  it("isValidDateKey rejeita datas inexistentes e formato errado", () => {
    expect(isValidDateKey("2026-02-28")).toBe(true);
    expect(isValidDateKey("2028-02-29")).toBe(true);
    expect(isValidDateKey("2026-02-29")).toBe(false);
    expect(isValidDateKey("2026-13-01")).toBe(false);
    expect(isValidDateKey("29/10/2026")).toBe(false);
  });

  it("isValidTimeZone e timeToMinutes", () => {
    expect(isValidTimeZone("America/Sao_Paulo")).toBe(true);
    expect(isValidTimeZone("Marte/Olympus")).toBe(false);
    expect(timeToMinutes("08:30")).toBe(510);
    expect(timeToMinutes("23:59")).toBe(1439);
  });
});

describe("AgendaInputSchema", () => {
  const base = { slug: "doacao-sangue", name: "Doação de sangue", unitId: 1, serviceId: 2, slotCapacity: 4 };

  it("aplica defaults (status, fuso, antecedência, campos)", () => {
    const r = AgendaInputSchema.parse(base);
    expect(r).toMatchObject({ status: "DRAFT", timezone: "America/Sao_Paulo", minAdvanceMinutes: 0, maxAdvanceDays: 30, requiredFields: {} });
  });

  it("rejeita slug, fuso, intervalo e capacidade inválidos", () => {
    const r = AgendaInputSchema.safeParse({ ...base, slug: "Doação!", timezone: "X/Y", slotCapacity: 0, dailyCapacity: 0, maxAdvanceDays: 400 });
    expect(Object.keys(fieldsOf(r)).sort()).toEqual(["dailyCapacity", "maxAdvanceDays", "slotCapacity", "slug", "timezone"]);
  });

  it("requiredFields só aceita campos configuráveis com modo válido", () => {
    expect(AgendaInputSchema.safeParse({ ...base, requiredFields: { cpf: "REQUIRED", phone: "OPTIONAL" } }).success).toBe(true);
    expect(AgendaInputSchema.safeParse({ ...base, requiredFields: { rg: "REQUIRED" } }).success).toBe(false);
    expect(AgendaInputSchema.safeParse({ ...base, requiredFields: { cpf: "SIM" } }).success).toBe(false);
  });

  it("update é parcial", () => {
    expect(AgendaUpdateSchema.safeParse({ name: "Novo nome" }).success).toBe(true);
    expect(AgendaUpdateSchema.safeParse({ slotCapacity: -1 }).success).toBe(false);
  });

  describe("textos de e-mail personalizados", () => {
    it("ausentes ficam undefined; trim; vazio vira null", () => {
      const r = AgendaInputSchema.parse(base);
      expect(r.confirmRequestSubject).toBeUndefined();
      const v = AgendaInputSchema.parse({ ...base, confirmRequestSubject: "  Olá {agenda}  ", confirmRequestBody: "   ", confirmedSubject: "", confirmedBody: null });
      expect(v).toMatchObject({ confirmRequestSubject: "Olá {agenda}", confirmRequestBody: null, confirmedSubject: null, confirmedBody: null });
      expect(AgendaUpdateSchema.parse({ confirmedBody: " " })).toEqual({ confirmedBody: null });
    });

    it("aceita as variáveis de cada e-mail", () => {
      const ok = AgendaInputSchema.safeParse({
        ...base,
        confirmRequestSubject: "{agenda} {data_hora} {prazo}",
        confirmRequestBody: "{agenda} {data_hora} {prazo} {link}",
        confirmedSubject: "{nome} {agenda} {data_hora}",
        confirmedBody: "{nome} {agenda} {data_hora} {link}",
      });
      expect(ok.success).toBe(true);
    });

    it("variável fora do conjunto: {nome}/{cpf} no pedido, {prazo} no confirmado; erro no campo certo", () => {
      const r = AgendaInputSchema.safeParse({
        ...base,
        confirmRequestSubject: "Oi {nome}",
        confirmRequestBody: "CPF {cpf}",
        confirmedSubject: "Prazo {prazo}",
        confirmedBody: "{Nome}",
      });
      expect(Object.keys(fieldsOf(r)).sort()).toEqual(["confirmRequestBody", "confirmRequestSubject", "confirmedBody", "confirmedSubject"]);
      expect(fieldsOf(r).confirmRequestBody).toContain("{cpf}");
      expect(AgendaUpdateSchema.safeParse({ confirmRequestBody: "{nome}" }).success).toBe(false);
    });

    it("chaves malformadas são literais e passam", () => {
      expect(AgendaInputSchema.safeParse({ ...base, confirmRequestBody: "{ } {} {{nome}} {" }).success).toBe(true);
    });

    it("limites: assunto 150; corpo do pedido 1000; corpo do confirmado 5000", () => {
      expect(
        AgendaInputSchema.safeParse({ ...base, confirmRequestSubject: "a".repeat(150), confirmRequestBody: "a".repeat(1000), confirmedSubject: "a".repeat(150), confirmedBody: "a".repeat(5000) })
          .success,
      ).toBe(true);
      const r = AgendaInputSchema.safeParse({ ...base, confirmRequestSubject: "a".repeat(151), confirmRequestBody: "a".repeat(1001), confirmedBody: "a".repeat(5001) });
      expect(Object.keys(fieldsOf(r)).sort()).toEqual(["confirmRequestBody", "confirmRequestSubject", "confirmedBody"]);
    });

    it("{link} só vale no corpo: no assunto é erro no campo", () => {
      const r = AgendaInputSchema.safeParse({ ...base, confirmRequestSubject: "{link}", confirmedSubject: "{nome} {link}", confirmRequestBody: "{link}", confirmedBody: "{link}" });
      expect(Object.keys(fieldsOf(r)).sort()).toEqual(["confirmRequestSubject", "confirmedSubject"]);
      expect(fieldsOf(r).confirmedSubject).toContain("{link}");
    });

    it.each(["http://x.com", "https://x.com/a", "www.x.com", "mailto:a@b.com", "tel:+5511999999999", "Veja HTTPS://X"])(
      "URL literal rejeitada nos 4 campos: %s",
      (url) => {
        const r = AgendaInputSchema.safeParse({ ...base, confirmRequestSubject: url, confirmRequestBody: url, confirmedSubject: url, confirmedBody: url });
        expect(Object.keys(fieldsOf(r)).sort()).toEqual(["confirmRequestBody", "confirmRequestSubject", "confirmedBody", "confirmedSubject"]);
        expect(fieldsOf(r).confirmedBody).toContain("{link}");
      },
    );

    it("caracteres bidi/largura zero rejeitados em assuntos e corpos", () => {
      for (const ch of ["\u200b", "\u200f", "\u202a", "\u202e", "\u2066", "\u2069", "\u2060", "\ufeff"]) {
        const r = AgendaInputSchema.safeParse({ ...base, confirmRequestSubject: `a${ch}b`, confirmRequestBody: `a${ch}b`, confirmedSubject: `a${ch}b`, confirmedBody: `a${ch}b` });
        expect(Object.keys(fieldsOf(r)).sort(), JSON.stringify(ch)).toEqual(["confirmRequestBody", "confirmRequestSubject", "confirmedBody", "confirmedSubject"]);
      }
    });

    it("assunto rejeita CR/LF/controles/U+2028; corpo aceita quebras de linha", () => {
      for (const bad of ["a\nb", "a\r\nBcc: x", "a\u0000b", "a\u2028b", "a\u0085b"]) {
        const r = AgendaInputSchema.safeParse({ ...base, confirmedSubject: bad });
        expect(Object.keys(fieldsOf(r)), JSON.stringify(bad)).toEqual(["confirmedSubject"]);
      }
      expect(AgendaInputSchema.safeParse({ ...base, confirmedBody: "linha 1\nlinha 2\r\n{nome}" }).success).toBe(true);
    });
  });
});

describe("regras de atendimento", () => {
  it("WEEKLY exige weekday 0..6; DATE exige data válida", () => {
    expect(AgendaRegraSchema.safeParse({ kind: "WEEKLY", weekday: 1, startTime: "08:00", endTime: "12:00", slotIntervalMinutes: 30 }).success).toBe(true);
    expect(AgendaRegraSchema.safeParse({ kind: "WEEKLY", weekday: 7, startTime: "08:00", endTime: "12:00", slotIntervalMinutes: 30 }).success).toBe(false);
    expect(AgendaRegraSchema.safeParse({ kind: "DATE", date: "2026-11-02", startTime: "08:00", endTime: "12:00", slotIntervalMinutes: 30, dailyCapacity: 10 }).success).toBe(true);
    expect(AgendaRegraSchema.safeParse({ kind: "DATE", date: "2026-02-30", startTime: "08:00", endTime: "12:00", slotIntervalMinutes: 30 }).success).toBe(false);
    expect(AgendaRegraSchema.safeParse({ kind: "MONTHLY", startTime: "08:00", endTime: "12:00", slotIntervalMinutes: 30 }).success).toBe(false);
  });

  it("horário HH:MM e início antes do fim", () => {
    expect(fieldsOf(AgendaRegraSchema.safeParse({ kind: "WEEKLY", weekday: 1, startTime: "12:00", endTime: "08:00", slotIntervalMinutes: 30 }))).toEqual({ endTime: "Início deve ser antes do fim" });
    expect(AgendaRegraSchema.safeParse({ kind: "WEEKLY", weekday: 1, startTime: "8:00", endTime: "24:00", slotIntervalMinutes: 30 }).success).toBe(false);
  });

  it("PUT rejeita janelas sobrepostas no mesmo dia, aceita em dias diferentes ou encostadas", () => {
    const w = (weekday: number, startTime: string, endTime: string) => ({ kind: "WEEKLY" as const, weekday, startTime, endTime, slotIntervalMinutes: 30 });
    expect(AgendaRegrasPutSchema.safeParse({ regras: [w(1, "08:00", "12:00"), w(1, "12:00", "17:00"), w(2, "08:00", "12:00")] }).success).toBe(true);
    const bad = AgendaRegrasPutSchema.safeParse({ regras: [w(1, "08:00", "12:00"), w(1, "11:00", "13:00")] });
    expect(fieldsOf(bad)).toEqual({ "regras.1": "Janela sobreposta a outra do mesmo dia" });
    const d = (date: string, startTime: string, endTime: string) => ({ kind: "DATE" as const, date, startTime, endTime, slotIntervalMinutes: 30 });
    expect(AgendaRegrasPutSchema.safeParse({ regras: [d("2026-11-02", "08:00", "12:00"), d("2026-11-02", "09:00", "10:00")] }).success).toBe(false);
    expect(AgendaRegrasPutSchema.safeParse({ regras: [d("2026-11-02", "08:00", "12:00"), w(1, "08:00", "12:00")] }).success).toBe(true);
  });
});

describe("BloqueioSchema", () => {
  it("dia inteiro ou faixa completa e ordenada", () => {
    expect(BloqueioSchema.safeParse({ date: "2026-12-25" }).success).toBe(true);
    expect(BloqueioSchema.safeParse({ date: "2026-12-24", startTime: "12:00", endTime: "18:00", reason: "Véspera" }).success).toBe(true);
    expect(fieldsOf(BloqueioSchema.safeParse({ date: "2026-12-24", startTime: "12:00" }))).toEqual({ endTime: "Informe início e fim, ou nenhum (dia inteiro)" });
    expect(fieldsOf(BloqueioSchema.safeParse({ date: "2026-12-24", endTime: "12:00" }))).toEqual({ startTime: "Informe início e fim, ou nenhum (dia inteiro)" });
    expect(fieldsOf(BloqueioSchema.safeParse({ date: "2026-12-24", startTime: "12:00", endTime: "12:00" }))).toEqual({ endTime: "Início deve ser antes do fim" });
  });
});

describe("QuestionarioInputSchema", () => {
  const perguntas = [
    { key: "tatuagem", text: "Fez tatuagem nos últimos 12 meses?", type: "BOOLEAN" },
    { key: "peso", text: "Seu peso (kg)", type: "NUMBER" },
    { key: "sexo", text: "Sexo", type: "SINGLE_CHOICE", opcoes: [{ value: "F", label: "Feminino" }, { value: "M", label: "Masculino" }] },
  ];

  it("aceita questionário válido com regras compatíveis", () => {
    const r = QuestionarioInputSchema.safeParse({
      perguntas,
      regras: [
        { perguntaKey: "tatuagem", operator: "EQ", value: true },
        { perguntaKey: "peso", operator: "LT", value: 50 },
        { perguntaKey: "sexo", operator: "IN", value: ["F"] },
      ],
    });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.perguntas[0]).toMatchObject({ required: true, opcoes: [] });
  });

  it("exige ao menos uma pergunta e chaves únicas", () => {
    expect(QuestionarioInputSchema.safeParse({ perguntas: [] }).success).toBe(false);
    expect(fieldsOf(QuestionarioInputSchema.safeParse({ perguntas: [perguntas[0], perguntas[0]] }))).toEqual({ "perguntas.1.key": "Chave repetida" });
  });

  it("valida opções conforme o tipo", () => {
    const r = QuestionarioInputSchema.safeParse({
      perguntas: [
        { key: "a", text: "A", type: "SINGLE_CHOICE", opcoes: [{ value: "x", label: "X" }] },
        { key: "b", text: "B", type: "TEXT", opcoes: [{ value: "x", label: "X" }] },
        { key: "c", text: "C", type: "MULTI_CHOICE", opcoes: [{ value: "x", label: "X" }, { value: "x", label: "Y" }] },
      ],
    });
    expect(fieldsOf(r)).toEqual({
      "perguntas.0.opcoes": "Perguntas de escolha exigem ao menos 2 opções",
      "perguntas.1.opcoes": "Somente perguntas de escolha têm opções",
      "perguntas.2.opcoes": "Valores de opção repetidos",
    });
  });

  it("rejeita regra com pergunta inexistente, operador incompatível ou valor fora das opções", () => {
    const r = QuestionarioInputSchema.safeParse({
      perguntas,
      regras: [
        { perguntaKey: "naoexiste", operator: "EQ", value: true },
        { perguntaKey: "tatuagem", operator: "GT", value: 1 },
        { perguntaKey: "sexo", operator: "EQ", value: "X" },
        { perguntaKey: "peso", operator: "IN", value: 50 },
        { perguntaKey: "peso", operator: "EQ", value: [50] },
        { perguntaKey: "peso", operator: "GTE", value: "50" },
        { perguntaKey: "tatuagem", operator: "EQ", value: "sim" },
        { perguntaKey: "sexo", operator: "EQ", value: 1 },
      ],
    });
    expect(fieldsOf(r)).toEqual({
      "regras.0.perguntaKey": "Pergunta inexistente",
      "regras.1.value": "Operador GT não se aplica a BOOLEAN",
      "regras.2.value": 'Valor "X" não é uma opção da pergunta',
      "regras.3.value": "IN exige uma lista de valores",
      "regras.4.value": "Valor deve ser único (não lista)",
      "regras.5.value": "Valor deve ser numérico",
      "regras.6.value": "Valor deve ser verdadeiro/falso",
      "regras.7.value": "Valor deve ser texto",
    });
  });
});

describe("AvailabilityQuerySchema", () => {
  it("aceita até 62 dias e rejeita intervalo invertido ou longo", () => {
    expect(AvailabilityQuerySchema.safeParse({ from: "2026-11-01", to: "2027-01-01" }).success).toBe(true); // 62 dias
    expect(fieldsOf(AvailabilityQuerySchema.safeParse({ from: "2026-11-01", to: "2027-01-02" }))).toEqual({ to: "Intervalo máximo de 62 dias" });
    expect(fieldsOf(AvailabilityQuerySchema.safeParse({ from: "2026-11-02", to: "2026-11-01" }))).toEqual({ to: "Fim antes do início" });
    expect(AvailabilityQuerySchema.safeParse({ from: "ontem", to: "2026-11-01" }).success).toBe(false);
  });
});

describe("payload público de agendamento", () => {
  const body = (donor: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    slotStart: "2026-10-29T11:00:00.000Z",
    donor,
    answers: { tatuagem: false },
    consent: true,
    consentVersion: "v1",
    ...extra,
  });

  it("só nome e e-mail quando a agenda não pede outros campos; normaliza e-mail", () => {
    const r = buildPublicAppointmentSchema({}).safeParse(body({ name: " Ana ", email: " Ana@Ex.COM " }));
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.donor).toEqual({ name: "Ana", email: "ana@ex.com" });
  });

  it("rejeita campo do doador que a agenda não pede (minimização)", () => {
    const r = buildPublicAppointmentSchema({}).safeParse(body({ name: "Ana", email: "a@ex.com", cpf: "52998224725" }));
    expect(r.success).toBe(false);
  });

  it("campos REQUIRED são obrigatórios e validados (CPF, telefone, nascimento)", () => {
    const schema = buildPublicAppointmentSchema({ cpf: "REQUIRED", phone: "REQUIRED", birthDate: "REQUIRED" });
    expect(Object.keys(fieldsOf(schema.safeParse(body({ name: "Ana", email: "a@ex.com" })))).sort()).toEqual(["donor.birthDate", "donor.cpf", "donor.phone"]);

    const bad = schema.safeParse(body({ name: "Ana", email: "a@ex.com", cpf: "111.111.111-11", phone: "123", birthDate: "2999-01-01" }));
    expect(fieldsOf(bad)).toEqual({ "donor.cpf": "CPF inválido", "donor.phone": "Telefone inválido", "donor.birthDate": "Data de nascimento inválida" });

    const ok = schema.safeParse(body({ name: "Ana", email: "a@ex.com", cpf: "529.982.247-25", phone: "(79) 99999-0000", birthDate: "1990-05-10" }));
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.data.donor).toMatchObject({ cpf: "52998224725", phone: "79999990000" });
  });

  it("campos OPTIONAL aceitam ausente/vazio, mas validam se vierem", () => {
    const schema = buildDonorSchema({ cpf: "OPTIONAL" });
    expect(schema.safeParse({ name: "Ana", email: "a@ex.com" }).success).toBe(true);
    const empty = schema.safeParse({ name: "Ana", email: "a@ex.com", cpf: "" });
    expect(empty.success).toBe(true);
    if (empty.success) expect(empty.data.cpf).toBeUndefined();
    expect(schema.safeParse({ name: "Ana", email: "a@ex.com", cpf: null }).success).toBe(true);
    expect(schema.safeParse({ name: "Ana", email: "a@ex.com", cpf: "123" }).success).toBe(false);
  });

  it("rejeita nascimento muito antigo e e-mail inválido", () => {
    const schema = buildDonorSchema({ birthDate: "REQUIRED" });
    expect(schema.safeParse({ name: "Ana", email: "a@ex.com", birthDate: "1850-01-01" }).success).toBe(false);
    expect(fieldsOf(schema.safeParse({ name: "Ana", email: "nao-e-email", birthDate: "1990-01-01" }))).toEqual({ email: "E-mail inválido" });
  });

  it("exige consentimento explícito, versão e horário ISO com fuso", () => {
    const schema = buildPublicAppointmentSchema({});
    const donor = { name: "Ana", email: "a@ex.com" };
    expect(fieldsOf(schema.safeParse(body(donor, { consent: false })))).toEqual({ consent: "É necessário aceitar o aviso de privacidade" });
    expect(schema.safeParse(body(donor, { consentVersion: "" })).success).toBe(false);
    expect(schema.safeParse(body(donor, { slotStart: "2026-10-29 08:00" })).success).toBe(false);
    expect(schema.safeParse(body(donor, { slotStart: "2026-10-29T08:00:00-03:00" })).success).toBe(true);
  });

  it("answers default {}, limita quantidade e tipos; honeypot é aceito para o controller decidir", () => {
    const schema = buildPublicAppointmentSchema({});
    const donor = { name: "Ana", email: "a@ex.com" };
    const noAnswers = schema.safeParse({ ...body(donor), answers: undefined });
    expect(noAnswers.success && noAnswers.data.answers).toEqual({});
    const many = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`q${i}`, true]));
    expect(schema.safeParse(body(donor, { answers: many })).success).toBe(false);
    expect(schema.safeParse(body(donor, { answers: { a: { nested: 1 } } })).success).toBe(false);
    const hp = schema.safeParse(body(donor, { website: "http://spam" }));
    expect(hp.success && hp.data.website).toBe("http://spam");
    const hp2 = schema.safeParse(body(donor, { contact_ref: "http://spam" }));
    expect(hp2.success && hp2.data.contact_ref).toBe("http://spam");
  });
});

describe("zodFieldErrors", () => {
  it("usa o caminho completo e mantém a primeira mensagem por campo; raiz vira '_'", () => {
    const r = AgendaRegrasPutSchema.safeParse(null);
    expect(Object.keys(fieldsOf(r))).toEqual(["_"]);
  });
});

describe("faixa etária, menores e consentimentos (decisões B/C)", () => {
  it("ageOn: anos completos; aniversário no próprio dia conta; 29/02 só em 01/03 no ano não bissexto", () => {
    expect(ageOn("2008-11-03", "2026-11-03")).toBe(18);
    expect(ageOn("2008-11-04", "2026-11-03")).toBe(17);
    expect(ageOn("2008-02-29", "2026-02-28")).toBe(17);
    expect(ageOn("2008-02-29", "2026-03-01")).toBe(18);
  });

  it("allowsMinors / hasAgePolicy / effectiveAgeRange", () => {
    const p = (minAge: number | null, maxAge: number | null, acceptsMinors = false) => ({ minAge, maxAge, acceptsMinors });
    expect(hasAgePolicy(p(null, null))).toBe(false);
    expect(hasAgePolicy(p(null, null, true))).toBe(true);
    expect(allowsMinors(p(16, null))).toBe(true);
    expect(allowsMinors(p(18, null))).toBe(false);
    expect(effectiveAgeRange(p(null, 60))).toEqual({ min: 18, max: 60 });
    expect(effectiveAgeRange(p(null, null, true))).toEqual({ min: 0, max: null });
    expect(effectiveAgeRange(p(16, 69))).toEqual({ min: 16, max: 69 });
  });

  it("effectiveRequiredFields: com política de idade, birthDate sempre REQUIRED", () => {
    expect(effectiveRequiredFields({ cpf: "OPTIONAL" }, { minAge: null, maxAge: null, acceptsMinors: false })).toEqual({ cpf: "OPTIONAL" });
    expect(effectiveRequiredFields({ birthDate: "OPTIONAL" }, { minAge: 18, maxAge: null, acceptsMinors: false })).toEqual({ birthDate: "REQUIRED" });
  });

  it("consentTextErrors: só em ACTIVE; saúde com questionário; responsável quando aceita menores", () => {
    const base = { status: "ACTIVE", publishedQuestionnaireId: 10, healthConsentText: null, guardianConsentText: null, minAge: 16, maxAge: null, acceptsMinors: false };
    expect(Object.keys(consentTextErrors(base))).toEqual(["healthConsentText", "guardianConsentText"]);
    expect(consentTextErrors({ ...base, status: "DRAFT" })).toEqual({});
    expect(consentTextErrors({ ...base, publishedQuestionnaireId: null, minAge: 18, healthConsentText: null })).toEqual({});
  });

  it("AgendaInputSchema/UpdateSchema: idades 0..120 inteiras e min <= max; update sem default de acceptsMinors", () => {
    const base = { slug: "a-b", name: "Agenda", unitId: 1, serviceId: 1, slotCapacity: 1 };
    expect(AgendaInputSchema.safeParse({ ...base, minAge: 18, maxAge: 69 }).success).toBe(true);
    expect(fieldsOf(AgendaInputSchema.safeParse({ ...base, minAge: 70, maxAge: 69 }))).toHaveProperty("maxAge");
    expect(AgendaInputSchema.safeParse({ ...base, maxAge: 121 }).success).toBe(false);
    expect(AgendaInputSchema.parse(base).acceptsMinors).toBe(false);
    expect(AgendaUpdateSchema.parse({})).toEqual({});
    expect(AgendaUpdateSchema.safeParse({ minAge: 30, maxAge: 20 }).success).toBe(false);
  });

  it("buildPublicAppointmentSchema: healthConsent literal true quando exigido; guardianConsent booleano opcional", () => {
    const body = { slotStart: "2026-11-03T12:00:00.000Z", donor: { name: "Maria", email: "m@example.com" }, consent: true, consentVersion: "v1" };
    const health = buildPublicAppointmentSchema({}, { requiresHealthConsent: true });
    expect(fieldsOf(health.safeParse(body))).toHaveProperty("healthConsent");
    expect(health.safeParse({ ...body, healthConsent: true }).success).toBe(true);
    expect(buildPublicAppointmentSchema({}).safeParse(body).success).toBe(true);
    expect(buildPublicAppointmentSchema({}).safeParse({ ...body, guardianConsent: "sim" }).success).toBe(false);
  });

  it("APPOINTMENT_STATUSES inclui PENDENTE_CONFIRMACAO e EXPIRADO (mesmo conjunto do CHECK da migration 04)", () => {
    expect(APPOINTMENT_STATUSES).toEqual(["PENDENTE_CONFIRMACAO", "AGENDADO", "CANCELADO", "COMPARECEU", "FALTOU", "EXPIRADO"]);
    expect(AdminAppointmentsQuerySchema.parse({ status: "EXPIRADO" }).status).toBe("EXPIRADO");
  });
});

describe("canonicalEmail (identifica a caixa de correio; nunca usado para enviar)", () => {
  it("minúsculas e sem espaços; +tag removido em qualquer provedor", () => {
    expect(canonicalEmail("  Ana+Newsletter@Empresa.Example ")).toBe("ana@empresa.example");
    expect(canonicalEmail("a.na+x+y@outlook.com")).toBe("a.na@outlook.com");
  });

  it("Gmail/Googlemail: sem pontos na parte local e domínio unificado", () => {
    expect(canonicalEmail("Maria.Silva+promo@googlemail.com")).toBe("mariasilva@gmail.com");
    expect(canonicalEmail("m.a.r.i.a@gmail.com")).toBe("maria@gmail.com");
  });

  it("bordas: '+' no início, sem '@', parte local só de pontos no Gmail", () => {
    expect(canonicalEmail("+tag@example.com")).toBe("+tag@example.com");
    expect(canonicalEmail("sem-arroba")).toBe("sem-arroba");
    expect(canonicalEmail("...@gmail.com")).toBe("...@gmail.com");
    // Usa o ÚLTIMO '@' (parte local entre aspas pode conter '@')
    expect(canonicalEmail('"a@b"+x@example.com')).toBe('"a@b"@example.com');
  });
});

describe("PublicAvailabilityQuerySchema (público: até 31 dias; admin segue com 62)", () => {
  it("31 dias passa, 32 não; o do admin aceita 62", () => {
    expect(PublicAvailabilityQuerySchema.safeParse({ from: "2026-11-01", to: "2026-12-01" }).success).toBe(true);
    const r = PublicAvailabilityQuerySchema.safeParse({ from: "2026-11-01", to: "2026-12-02" });
    expect(fieldsOf(r).to).toMatch(/31/);
    expect(AvailabilityQuerySchema.safeParse({ from: "2026-11-01", to: "2026-12-31" }).success).toBe(true);
  });
});

describe("parte B: intervalo só na regra", () => {
  it("AgendaInputSchema/UpdateSchema não têm mais slotIntervalMinutes (campo enviado é descartado)", () => {
    const base = { slug: "doacao", name: "Doação", unitId: 1, serviceId: 2, slotCapacity: 4 };
    expect("slotIntervalMinutes" in AgendaInputSchema.parse({ ...base, slotIntervalMinutes: 30 })).toBe(false);
    expect("slotIntervalMinutes" in AgendaUpdateSchema.parse({ slotIntervalMinutes: 30 })).toBe(false);
  });

  it("regra exige slotIntervalMinutes inteiro 5..720 (sem null nem ausente)", () => {
    const rule = { kind: "WEEKLY" as const, weekday: 1, startTime: "08:00", endTime: "12:00" };
    expect(Object.keys(fieldsOf(AgendaRegraSchema.safeParse(rule)))).toEqual(["slotIntervalMinutes"]);
    expect(AgendaRegraSchema.safeParse({ ...rule, slotIntervalMinutes: null }).success).toBe(false);
    expect(AgendaRegraSchema.safeParse({ ...rule, slotIntervalMinutes: 4 }).success).toBe(false);
    expect(AgendaRegraSchema.safeParse({ ...rule, slotIntervalMinutes: 721 }).success).toBe(false);
    expect(AgendaRegraSchema.safeParse({ ...rule, slotIntervalMinutes: 5 }).success).toBe(true);
    expect(AgendaRegraSchema.safeParse({ ...rule, slotIntervalMinutes: 720 }).success).toBe(true);
  });
});

describe("parte C: consentimento global", () => {
  it("legacyConsentFieldErrors aponta cada campo de consentimento por agenda presente no corpo", () => {
    expect(legacyConsentFieldErrors({ name: "x" })).toEqual({});
    expect(legacyConsentFieldErrors(null)).toEqual({});
    expect(Object.keys(legacyConsentFieldErrors({ privacyNotice: null, consentVersion: "v1", healthConsentText: "a", guardianConsentText: "b" })).sort()).toEqual([
      "consentVersion",
      "guardianConsentText",
      "healthConsentText",
      "privacyNotice",
    ]);
  });

  it("normalizeGlobalConsentText: vazio/branco vira null; texto é preservado SEM trim", () => {
    expect(normalizeGlobalConsentText(null)).toBeNull();
    expect(normalizeGlobalConsentText(" \t \n ")).toBeNull();
    expect(normalizeGlobalConsentText("  texto  ")).toBe("  texto  ");
  });

  it("GlobalConsentPutSchema: três textos + ifVersion obrigatórios; sem versão nova do cliente; teto 20k", () => {
    const ok = { privacyNotice: " a ", healthConsentText: null, guardianConsentText: null, ifVersion: null };
    expect(GlobalConsentPutSchema.parse(ok).privacyNotice).toBe(" a ");
    expect(Object.keys(fieldsOf(GlobalConsentPutSchema.safeParse({ ...ok, consentVersion: "G-9" })))).toEqual(["_"]);
    expect(GlobalConsentPutSchema.safeParse({ ...ok, ifVersion: undefined }).success).toBe(false);
    expect(GlobalConsentPutSchema.safeParse({ ...ok, privacyNotice: "a".repeat(20001) }).success).toBe(false);
    expect(GlobalConsentPutSchema.safeParse({ ...ok, privacyNotice: "a".repeat(20000), ifVersion: "G-1" }).success).toBe(true);
  });

  it("agendaAgePolicy: campos ausentes = sem limite e não aceita menores", () => {
    expect(agendaAgePolicy({})).toEqual({ minAge: null, maxAge: null, acceptsMinors: false });
    expect(agendaAgePolicy({ minAge: 16, acceptsMinors: true })).toEqual({ minAge: 16, maxAge: null, acceptsMinors: true });
  });
});
