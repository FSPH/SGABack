import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { createPrismaMock } from "../../../../test/prismaMock.ts";
import { CPF_REQUIRED, NOW, PEPPER, POLICY, SLOT, agendaRow, appointmentBody, appointmentBodyNoEmail, questionarioRow } from "../../../../test/captacaoFixtures.ts";

// Política de e-mail do doador por agenda (donorEmailMode x confirmationMode): matriz completa pelo fluxo real
// rota -> controller -> booking -> outbox. A resposta uniforme do EMAIL_CONFIRM também é coberta em
// captacaoPublic.test.ts / captacaoPublic.pentest.test.ts (inalterados).
let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", async () => ({
  db: () => prismaMock,
  dbUnscoped: (await import("../../../../test/publicTenantFake.ts")).dbUnscopedFake,
}));
const notifyEmailQueued = vi.fn();
vi.mock("../../infra/emailWorker.ts", () => ({ notifyEmailQueued: (id: unknown) => notifyEmailQueued(id) }));

const captacaoPublic = (await import("./captacaoPublic.ts")).default;
const { resetPublicRateLimits } = await import("./captacaoPublic.ts");
const { errorHandler } = await import("../../../../platform/http/errorHandler.ts");
const { createCaptacaoHasher, generateToken, hashToken } = await import("../../infra/captacaoToken.ts");
const { setTransport } = await import("../../../../platform/mail/mailer.ts");
const { resetCaptchaWarning } = await import("../../infra/captacaoCaptcha.ts");

const MOUNT = "/api/public/captacao";
/** Rotas por empresa: slug da empresa no caminho (a empresa Padrão, id 1, no resolver de teste). */
const BASE = `${MOUNT}/e/padrao`;
const hasher = createCaptacaoHasher(PEPPER);
let ipSeq = 0;
let ip = "";

function app() {
  const a = new Hono();
  a.route(MOUNT, captacaoPublic);
  a.onError(errorHandler);
  return a;
}
const request = (method: string, path: string, body?: unknown) =>
  app().request(`${BASE}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const book = (body: unknown) => request("POST", "/agendas/doacao-sangue/agendamentos", body);

const fetchMock = vi.fn();
const verifyOk = () => ({ ok: true, json: async () => ({ success: true }) });
const created = () => prismaMock.captacaoAgendamento.create.mock.calls[0][0].data;
const outbox = () => prismaMock.captacaoEmailOutbox.create.mock.calls.map((c: any) => c[0].data);
const transport = { send: vi.fn(async () => {}) };

/** Agenda sem questionário (a matriz não depende da triagem), com a política e os campos pedidos. */
function useAgenda(policy: Record<string, unknown>, requiredFields: Record<string, unknown> = CPF_REQUIRED) {
  prismaMock.captacaoAgenda.findUnique.mockResolvedValue(
    agendaRow({ ...policy, requiredFields, publishedQuestionnaireId: null }),
  );
}
const withEmail = (extra: Record<string, unknown> = {}) =>
  appointmentBody({ healthConsent: undefined, answers: {}, donor: { name: "Maria Silva", email: "maria@example.com", cpf: "52998224725" }, captchaToken: "tok-ok", ...extra });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  prismaMock = createPrismaMock();
  resetPublicRateLimits();
  resetCaptchaWarning();
  ip = `10.7.0.${++ipSeq}`;
  process.env.CAPTACAO_PEPPER = PEPPER;
  process.env.TRUST_PROXY = "true";
  process.env.CAPTACAO_PUBLIC_BASE_URL = "https://site.example/agendamento/{token}";
  process.env.CAPTACAO_CAPTCHA_SECRET = "turnstile-secret";
  setTransport(transport);
  notifyEmailQueued.mockReset();
  fetchMock.mockReset().mockResolvedValue(verifyOk());
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});

  prismaMock.captacaoQuestionario.findUnique.mockResolvedValue(questionarioRow());
  prismaMock.$queryRaw.mockResolvedValue([{ id: 1 }]);
  prismaMock.captacaoAgendamento.findMany.mockResolvedValue([]);
  prismaMock.captacaoAgendamento.create.mockImplementation(async ({ data }: any) => ({ id: 5, ...data }));
  prismaMock.captacaoEmailOutbox.create.mockImplementation(async ({ data }: any) => ({ id: 7, status: data.status, lastError: data.lastError ?? null }));
  prismaMock.captacaoEmailQuota.count.mockResolvedValue(0);
  useAgenda(POLICY.emailConfirm);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.TRUST_PROXY;
  delete process.env.CAPTACAO_PUBLIC_BASE_URL;
  delete process.env.CAPTACAO_CAPTCHA_SECRET;
  setTransport(undefined);
});

describe("EMAIL_CONFIRM (REQUIRED): igual ao fluxo atual, sem CAPTCHA e sem token na resposta", () => {
  it("201 pendente com nextStep CHECK_EMAIL, sem manageToken; CAPTCHA nem é consultado", async () => {
    const res = await book(withEmail({ captchaToken: undefined }));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toMatchObject({ emailStatus: "PENDING", nextStep: "CHECK_EMAIL", appointment: { status: "PENDENTE_CONFIRMACAO", confirmable: true } });
    expect(body).not.toHaveProperty("manageToken");
    expect(created()).toMatchObject({ status: "PENDENTE_CONFIRMACAO", donorEmail: "maria@example.com" });
    expect(created()).not.toHaveProperty("confirmedAt");
    expect(outbox()[0]).toMatchObject({ kind: "CONFIRMATION_REQUEST", status: "PENDING" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sem SMTP 503 MAILER_DISABLED; sem links públicos 503 antes de ler o corpo; teto 429 (todos mantidos)", async () => {
    setTransport(null);
    expect((await (await book(withEmail())).json()).code).toBe("MAILER_DISABLED");
    setTransport(transport);
    prismaMock.captacaoEmailQuota.count.mockResolvedValue(5);
    expect((await book(withEmail())).status).toBe(429);
    prismaMock.captacaoEmailQuota.count.mockResolvedValue(0);
    delete process.env.CAPTACAO_PUBLIC_BASE_URL;
    const res = await book("{");
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("SERVICE_UNAVAILABLE");
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
  });

  it("captchaToken enviado em EMAIL_CONFIRM é ignorado (não gravado, não verificado)", async () => {
    expect((await book(withEmail({ captchaToken: "qualquer" }))).status).toBe(201);
    expect(JSON.stringify(created())).not.toContain("qualquer");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("NOTIFY_ONLY + e-mail REQUIRED: nasce AGENDADO; e-mail é só aviso", () => {
  beforeEach(() => useAgenda(POLICY.notifyRequired));

  it("201 AGENDADO com manageToken (hash = token_hash gravado), nextStep CHECK_EMAIL e CONFIRMATION com o link", async () => {
    const res = await book(withEmail());
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toMatchObject({
      emailStatus: "PENDING",
      nextStep: "CHECK_EMAIL",
      appointment: { status: "AGENDADO", slotStart: SLOT, confirmable: false, cancelable: true, confirmExpiresAt: null },
    });
    expect(body.manageToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(hashToken(body.manageToken)).toBe(created().tokenHash);
    expect(created()).toMatchObject({ status: "AGENDADO", confirmedAt: NOW, confirmExpiresAt: null, donorEmail: "maria@example.com" });
    expect(outbox()).toHaveLength(1);
    expect(outbox()[0]).toMatchObject({ kind: "CONFIRMATION", status: "PENDING", toEmail: "maria@example.com" });
    expect(outbox()[0].textBody).toContain(`https://site.example/agendamento/${body.manageToken}`);
    expect(notifyEmailQueued).toHaveBeenCalledWith(7);
  });

  it("exige CAPTCHA: verifica server-side no Turnstile com secret, token e o IP do cliente (sem logar o token)", async () => {
    expect((await book(withEmail())).status).toBe(201);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    expect(init.method).toBe("POST");
    expect(Object.fromEntries(init.body)).toEqual({ secret: "turnstile-secret", response: "tok-ok", remoteip: ip });
    expect(JSON.stringify([...(console.warn as any).mock.calls, ...(console.error as any).mock.calls])).not.toContain("tok-ok");
  });

  it("SMTP desligado: NUNCA 503 por e-mail; agendado, outbox SKIPPED, emailStatus SKIPPED, sem disparo", async () => {
    setTransport(null);
    const res = await book(withEmail());
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toMatchObject({ emailStatus: "SKIPPED", nextStep: "CHECK_EMAIL", appointment: { status: "AGENDADO" } });
    expect(body.manageToken).toBeTruthy();
    expect(outbox()[0]).toMatchObject({ kind: "CONFIRMATION", status: "SKIPPED" });
    expect(outbox()[0]).not.toHaveProperty("toEmail");
    expect(notifyEmailQueued.mock.calls.filter((c) => c[0] != null)).toEqual([]);
  });

  it("tetos de e-mail (destinatário e rede) estourados viram SKIPPED, nunca 429; agendamento fica", async () => {
    prismaMock.captacaoEmailQuota.count.mockResolvedValue(99);
    const res = await book(withEmail());
    expect(res.status).toBe(201);
    expect((await res.json()).emailStatus).toBe("SKIPPED");
    expect(outbox()[0]).toMatchObject({ status: "SKIPPED", lastError: "RECIPIENT_CAP" });

    prismaMock.captacaoAgendamento.create.mockClear();
    prismaMock.captacaoEmailOutbox.create.mockClear();
    prismaMock.captacaoEmailQuota.count.mockImplementation(async ({ where }: any) => (where.ipHash ? 99 : 0));
    const ipCapped = await book(withEmail({ donor: { name: "Outra Pessoa", email: "outra@example.com", cpf: "11144477735" } }));
    expect(ipCapped.status).toBe(201);
    expect(outbox()[0]).toMatchObject({ status: "SKIPPED", lastError: "IP_CAP" });
  });

  it("links públicos ausentes não derrubam o agendamento (só o link some do aviso)", async () => {
    delete process.env.CAPTACAO_PUBLIC_BASE_URL;
    const res = await book(withEmail());
    expect(res.status).toBe(201);
    expect(outbox()[0].textBody).not.toContain("site.example");
  });

  it("duplicidade (mesma personKey no dia) => 409 ALREADY_BOOKED explícito, sem dados do existente e sem gravar", async () => {
    const personKey = hasher.personKey({ cpf: "52998224725", email: "maria@example.com" });
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([{ slotStart: new Date(SLOT), status: "AGENDADO", personKey, ipHash: null }]);
    const res = await book(withEmail());
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toEqual({ error: expect.any(String), code: "ALREADY_BOOKED" });
    expect(JSON.stringify(body)).not.toMatch(/maria|slotStart|id/i);
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgendamento.findFirst).not.toHaveBeenCalled();
  });

  it("corrida pega pelo índice parcial (P2002) => 409 ALREADY_BOOKED", async () => {
    prismaMock.captacaoAgendamento.create.mockRejectedValue(Object.assign(new Error("Unique constraint"), { code: "P2002" }));
    const res = await book(withEmail());
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("ALREADY_BOOKED");
    expect(notifyEmailQueued.mock.calls.filter((c) => c[0] != null)).toEqual([]);
  });

  it("teto de agendamentos por rede (CAPTACAO_MAX_PER_IP_DAY) continua valendo: 429 IP_DAILY_LIMIT", async () => {
    const ipHash = hasher.ipHash(ip);
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue(Array.from({ length: 5 }, (_, i) => ({ slotStart: new Date(SLOT), status: "AGENDADO", personKey: `k${i}`, ipHash })));
    const res = await book(withEmail());
    expect(res.status).toBe(429);
    expect((await res.json()).code).toBe("IP_DAILY_LIMIT");
  });
});

describe("NOTIFY_ONLY + e-mail OPTIONAL", () => {
  beforeEach(() => useAgenda(POLICY.notifyOptional));

  it("com e-mail informado: CONFIRMATION enfileirada, nextStep CHECK_EMAIL", async () => {
    const res = await book(withEmail());
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ nextStep: "CHECK_EMAIL", emailStatus: "PENDING", appointment: { status: "AGENDADO" } });
    expect(outbox()[0]).toMatchObject({ kind: "CONFIRMATION", toEmail: "maria@example.com" });
  });

  it("sem e-mail (ausente ou vazio): AGENDADO, donor_email nulo, NADA enfileirado, nextStep BOOKED, personKey pelo CPF", async () => {
    for (const donor of [{ name: "Maria Silva", cpf: "52998224725" }, { name: "Maria Silva", cpf: "52998224725", email: "" }]) {
      prismaMock.captacaoAgendamento.create.mockClear();
      ipSeq++;
      ip = `10.7.1.${ipSeq}`;
      const res = await book(appointmentBodyNoEmail({ healthConsent: undefined, answers: {}, donor }));
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body).toMatchObject({ emailStatus: "NONE", nextStep: "BOOKED", appointment: { status: "AGENDADO" } });
      expect(body.manageToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(created()).toMatchObject({ status: "AGENDADO", donorEmail: null, donorCpf: "52998224725", personKey: hasher.personKey({ cpf: "52998224725" }) });
    }
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
    expect(prismaMock.captacaoEmailQuota.create).not.toHaveBeenCalled();
    expect(notifyEmailQueued.mock.calls.filter((c) => c[0] != null)).toEqual([]);
  });

  it("sem e-mail funciona mesmo sem SMTP nem links públicos (nada de e-mail a exigir)", async () => {
    setTransport(null);
    delete process.env.CAPTACAO_PUBLIC_BASE_URL;
    expect((await book(appointmentBodyNoEmail({ healthConsent: undefined, answers: {} }))).status).toBe(201);
  });

  it("identidade: sem e-mail e sem CPF (agenda mal configurada) => 400 por campo; e-mail inválido => 400", async () => {
    useAgenda(POLICY.notifyOptional, {});
    const res = await book(appointmentBodyNoEmail({ healthConsent: undefined, answers: {}, donor: { name: "Maria Silva" } }));
    expect(res.status).toBe(400);
    expect((await res.json()).fields["donor.cpf"]).toBe("Informe CPF, e-mail ou telefone");
    useAgenda(POLICY.notifyOptional);
    const bad = await book(withEmail({ donor: { name: "Maria Silva", email: "x", cpf: "52998224725" } }));
    expect((await bad.json()).fields["donor.email"]).toBeTruthy();
  });
});

describe("OFF (sem e-mail)", () => {
  beforeEach(() => useAgenda(POLICY.off));

  it("AGENDADO sem e-mail, nada enfileirado, manageToken na resposta, CAPTCHA verificado", async () => {
    const res = await book(appointmentBodyNoEmail({ healthConsent: undefined, answers: {} }));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toMatchObject({ emailStatus: "NONE", nextStep: "BOOKED", appointment: { status: "AGENDADO" } });
    expect(hashToken(body.manageToken)).toBe(created().tokenHash);
    expect(created()).toMatchObject({ donorEmail: null });
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("enviar a chave donor.email é rejeitado (.strict); CPF é obrigatório", async () => {
    const res = await book(withEmail());
    expect(res.status).toBe(400);
    expect((await res.json()).fields.donor).toMatch(/email/);
    const noCpf = await book(appointmentBodyNoEmail({ healthConsent: undefined, answers: {}, donor: { name: "Maria Silva" } }));
    expect((await noCpf.json()).fields["donor.cpf"]).toBeTruthy();
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
  });

  it("duplicidade => 409 ALREADY_BOOKED", async () => {
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([{ slotStart: new Date(SLOT), status: "AGENDADO", personKey: hasher.personKey({ cpf: "52998224725" }), ipHash: null }]);
    const res = await book(appointmentBodyNoEmail({ healthConsent: undefined, answers: {} }));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("ALREADY_BOOKED");
  });

  it("o doador consulta e cancela só com o manageToken; cancelar não tenta e-mail (não há destinatário)", async () => {
    const token = generateToken();
    const row = (status: string) => ({
      id: 5, agendaId: 1, status, slotStart: new Date(SLOT), slotDate: new Date("2026-11-03T00:00:00Z"), donorEmail: null, anonymizedAt: null,
      confirmExpiresAt: null, agenda: { slug: "doacao-sangue", name: "Doação de sangue", timezone: "America/Sao_Paulo", instructions: null },
    });
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(row("AGENDADO"));
    const got = await request("GET", `/agendamentos/${token}`);
    expect(got.status).toBe(200);
    expect(await got.json()).toMatchObject({ status: "AGENDADO", cancelable: true });

    prismaMock.captacaoAgendamento.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.captacaoResposta.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.captacaoEmailOutbox.updateMany.mockResolvedValue({ count: 0 });
    const cancel = await request("POST", `/agendamentos/${token}/cancelar`, {});
    expect(cancel.status).toBe(200);
    expect((await cancel.json()).status).toBe("CANCELADO");
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
  });

  it("exclusão pelo titular (anonimização) com e-mail nulo funciona e audita SELF_ERASE", async () => {
    const token = generateToken();
    prismaMock.captacaoAgendamento.findUnique
      .mockResolvedValueOnce({ id: 5, agendaId: 1, status: "AGENDADO", slotStart: new Date(SLOT), slotDate: new Date("2026-11-03T00:00:00Z"), donorEmail: null, anonymizedAt: null, confirmExpiresAt: null, agenda: { slug: "x", name: "x", timezone: "America/Sao_Paulo", instructions: null } })
      .mockResolvedValueOnce({ id: 5, agendaId: 1, status: "CANCELADO", slotStart: new Date(SLOT), donorEmail: null, agenda: { name: "x", timezone: "America/Sao_Paulo" } });
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.captacaoResposta.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.captacaoEmailOutbox.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.$queryRaw.mockResolvedValue([{ id: 5 }]);
    const res = await request("POST", `/agendamentos/${token}/excluir`, {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });
    expect(prismaMock.captacaoAuditLog.createMany.mock.calls[0][0].data[0]).toMatchObject({ action: "SELF_ERASE", agendamentoId: 5 });
  });
});

describe("CAPTCHA (Turnstile) nos modos sem confirmação", () => {
  beforeEach(() => useAgenda(POLICY.notifyRequired));
  const none = () => expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();

  it("token ausente => 400 CAPTCHA_FAILED sem consultar o provedor nem gravar", async () => {
    const res = await book(withEmail({ captchaToken: undefined }));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("CAPTCHA_FAILED");
    expect(fetchMock).not.toHaveBeenCalled();
    none();
  });

  it("rejeitado pelo provedor => 403 CAPTCHA_FAILED; nada gravado", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ success: false, "error-codes": ["invalid-input-response"] }) });
    const res = await book(withEmail());
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("CAPTCHA_FAILED");
    none();
  });

  it("provedor fora do ar, timeout, HTTP 500 ou resposta inválida => 503 CAPTCHA_UNAVAILABLE (fail-closed)", async () => {
    for (const impl of [
      () => Promise.reject(new Error("ECONNREFUSED tok-ok")),
      () => Promise.resolve({ ok: false, json: async () => ({}) }),
      () => Promise.resolve({ ok: true, json: async () => ({ nope: 1 }) }),
      () => Promise.resolve({ ok: true, json: async () => "x" }),
    ]) {
      fetchMock.mockImplementation(impl);
      ip = `10.7.2.${++ipSeq}`;
      const res = await book(withEmail());
      expect(res.status).toBe(503);
      expect((await res.json()).code).toBe("CAPTCHA_UNAVAILABLE");
    }
    none();
    expect(JSON.stringify((console.error as any).mock.calls)).not.toContain("tok-ok");
  });

  it("segredo ausente => 503 CAPTCHA_UNAVAILABLE (fail-closed) em produção, NODE_ENV indefinido e sem opt-in; só o opt-in em teste/dev pula", async () => {
    delete process.env.CAPTACAO_CAPTCHA_SECRET;
    const nodeEnv = process.env.NODE_ENV;
    try {
      for (const [env, optIn] of [["production", "true"], [undefined, "true"], ["test", undefined]] as const) {
        if (env) process.env.NODE_ENV = env;
        else delete process.env.NODE_ENV;
        if (optIn) process.env.CAPTACAO_CAPTCHA_DISABLED = optIn;
        else delete process.env.CAPTACAO_CAPTCHA_DISABLED;
        ip = `10.7.3.${++ipSeq}`;
        const res = await book(withEmail());
        expect(res.status).toBe(503);
        expect((await res.json()).code).toBe("CAPTCHA_UNAVAILABLE");
        none();
      }
      process.env.NODE_ENV = "test";
      process.env.CAPTACAO_CAPTCHA_DISABLED = "true";
      ip = `10.7.3.${++ipSeq}`;
      expect((await book(withEmail({ captchaToken: undefined }))).status).toBe(201);
    } finally {
      process.env.NODE_ENV = nodeEnv;
      delete process.env.CAPTACAO_CAPTCHA_DISABLED;
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect((console.warn as any).mock.calls.flat().join(" ")).toContain("CAPTACAO_CAPTCHA_DISABLED");
  });

  it("token acima de 2048 caracteres => 400 de validação (nunca chega ao provedor)", async () => {
    const res = await book(withEmail({ captchaToken: "x".repeat(2049) }));
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("inelegível/validação inválida não consome o CAPTCHA (verifica depois da validação do corpo)", async () => {
    expect((await book(withEmail({ consent: false }))).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("CANCELLATION disparado pelo token respeita o teto por rede", () => {
  const cancelRow = (status: string) => ({
    id: 5, agendaId: 1, status, slotStart: new Date(SLOT), slotDate: new Date("2026-11-03T00:00:00Z"), donorEmail: "maria@example.com",
    donorName: "Maria Silva", anonymizedAt: null, confirmExpiresAt: null,
    agenda: { slug: "doacao-sangue", name: "Doação de sangue", timezone: "America/Sao_Paulo", instructions: null },
  });

  it("rede acima do teto: cancela, mas o e-mail vira outbox SKIPPED (IP_CAP) e nada é disparado", async () => {
    const token = generateToken();
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValueOnce(cancelRow("AGENDADO")).mockResolvedValue(cancelRow("CANCELADO"));
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.captacaoResposta.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.captacaoEmailOutbox.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.captacaoEmailQuota.count.mockImplementation(async ({ where }: any) => (where.ipHash ? 99 : 0));
    const res = await request("POST", `/agendamentos/${token}/cancelar`, {});
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe("CANCELADO");
    expect(outbox()[0]).toMatchObject({ kind: "CANCELLATION", status: "SKIPPED", lastError: "IP_CAP" });
    expect(notifyEmailQueued).toHaveBeenCalledWith(null);
  });
});

describe("honeypot coerente com o modo da agenda", () => {
  it("NOTIFY_ONLY com SMTP desligado: emailStatus SKIPPED, como o modo real", async () => {
    setTransport(undefined);
    useAgenda(POLICY.notifyRequired);
    const notify = await (await book(withEmail({ website: "http://spam.example" }))).json();
    expect(notify).toMatchObject({ emailStatus: "SKIPPED", nextStep: "CHECK_EMAIL", appointment: { status: "AGENDADO" } });
  });

  it("EMAIL_CONFIRM: pendente sem token; NOTIFY_ONLY/OFF: AGENDADO com manageToken descartável; nada gravado nem verificado", async () => {
    const honey = (extra: Record<string, unknown> = {}) => withEmail({ website: "http://spam.example", ...extra });
    const mail = await (await book(honey())).json();
    expect(mail).toMatchObject({ emailStatus: "PENDING", nextStep: "CHECK_EMAIL", appointment: { status: "PENDENTE_CONFIRMACAO" } });
    expect(mail).not.toHaveProperty("manageToken");

    useAgenda(POLICY.notifyRequired);
    const notify = await (await book(honey())).json();
    expect(notify).toMatchObject({ emailStatus: "PENDING", nextStep: "CHECK_EMAIL", appointment: { status: "AGENDADO" } });
    expect(notify.manageToken).toMatch(/^[A-Za-z0-9_-]{43}$/);

    useAgenda(POLICY.off);
    const off = await (await book(honey({ donor: { name: "Maria Silva", cpf: "52998224725" } }))).json();
    expect(off).toMatchObject({ emailStatus: "NONE", nextStep: "BOOKED", appointment: { status: "AGENDADO" } });
    expect(off.manageToken).toBeTruthy();

    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("mudança de política entre a validação e o lock / com pendentes existentes", () => {
  it("a agenda virou NOTIFY_ONLY depois da validação (sem CAPTCHA conferido) => 409 AGENDA_CHANGED, nada gravado", async () => {
    prismaMock.captacaoAgenda.findUnique
      .mockResolvedValueOnce(agendaRow({ ...POLICY.emailConfirm, requiredFields: CPF_REQUIRED, publishedQuestionnaireId: null }))
      .mockResolvedValue(agendaRow({ ...POLICY.notifyRequired, requiredFields: CPF_REQUIRED, publishedQuestionnaireId: null }));
    const res = await book(withEmail({ captchaToken: undefined }));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("AGENDA_CHANGED");
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
  });

  it("pendente criado em EMAIL_CONFIRM continua confirmável (e cancelável) depois de a agenda virar NOTIFY_ONLY/OFF", async () => {
    useAgenda(POLICY.off);
    const token = generateToken();
    const pending = {
      id: 5, agendaId: 1, status: "PENDENTE_CONFIRMACAO", slotStart: new Date(SLOT), slotDate: new Date("2026-11-03T00:00:00Z"),
      donorName: "Maria Silva", donorEmail: "maria@example.com", anonymizedAt: null, confirmExpiresAt: new Date(NOW.getTime() + 10 * 60_000),
      agenda: { slug: "doacao-sangue", name: "Doação de sangue", timezone: "America/Sao_Paulo", instructions: null },
    };
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(pending);
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.captacaoEmailOutbox.updateMany.mockResolvedValue({ count: 0 });
    const res = await request("POST", `/agendamentos/${token}/confirmar`, {});
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ alreadyConfirmed: false, appointment: { status: "AGENDADO" } });
    expect(outbox()[0]).toMatchObject({ kind: "CONFIRMATION", toEmail: "maria@example.com" });

    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(pending);
    prismaMock.captacaoAgendamento.updateMany.mockReset().mockResolvedValue({ count: 0 });
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    prismaMock.captacaoResposta.deleteMany.mockResolvedValue({ count: 0 });
    const cancel = await request("POST", `/agendamentos/${token}/cancelar`, {});
    expect(cancel.status).toBe(200);
  });
});

describe("vitrine pública: política no JSON da agenda", () => {
  const getAgenda = async () => (await request("GET", "/agendas/doacao-sangue")).json();

  it.each([
    ["emailConfirm", "REQUIRED", "EMAIL_CONFIRM", false, 30],
    ["notifyRequired", "REQUIRED", "NOTIFY_ONLY", true, null],
    ["notifyOptional", "OPTIONAL", "NOTIFY_ONLY", true, null],
    ["off", "OFF", "NOTIFY_ONLY", true, null],
  ] as const)("%s", async (key, email, confirmation, requiresCaptcha, ttl) => {
    useAgenda(POLICY[key]);
    const body = await getAgenda();
    expect(body.fields.email).toBe(email);
    expect(body.confirmation).toBe(confirmation);
    expect(body.requiresCaptcha).toBe(requiresCaptcha);
    expect(body.confirmTtlMinutes).toBe(ttl);
    expect(JSON.stringify(body)).not.toMatch(/CAPTACAO_CAPTCHA|turnstile-secret/);
  });

  it("agenda legada sem as colunas (linha antiga) cai no default seguro REQUIRED + EMAIL_CONFIRM", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue({ ...agendaRow({ requiredFields: CPF_REQUIRED, publishedQuestionnaireId: null }), donorEmailMode: undefined, confirmationMode: undefined });
    const body = await getAgenda();
    expect(body).toMatchObject({ confirmation: "EMAIL_CONFIRM", requiresCaptcha: false, fields: { email: "REQUIRED" } });
  });
});

describe("textos de e-mail personalizados: NOTIFY_ONLY envia o CONFIRMATION custom", () => {
  it("assunto e corpo B da agenda no outbox; link anexado quando o corpo não tem {link}", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(
      agendaRow({
        ...POLICY.notifyRequired,
        requiredFields: CPF_REQUIRED,
        publishedQuestionnaireId: null,
        confirmedSubject: "{nome}: {agenda} confirmado",
        confirmedBody: "Olá {nome}, {agenda} em {data_hora}.",
      }),
    );
    const res = await book(withEmail());
    expect(res.status).toBe(201);
    const body = await res.json();
    const mail = outbox()[0];
    expect(mail).toMatchObject({ kind: "CONFIRMATION", status: "PENDING", subject: "Maria: Doação de sangue confirmado" });
    expect(mail.textBody.startsWith("Olá Maria, Doação de sangue em ")).toBe(true);
    expect(mail.textBody).toContain(`https://site.example/agendamento/${body.manageToken}`);
    expect(body).not.toHaveProperty("confirmedBody");
  });
});
