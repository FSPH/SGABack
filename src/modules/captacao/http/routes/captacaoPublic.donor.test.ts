import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { createPrismaMock } from "../../../../test/prismaMock.ts";
import { NOW, PEPPER, SLOT, agendaRow, appointmentBody, appointmentBodyNoEmail, POLICY, questionarioRow } from "../../../../test/captacaoFixtures.ts";

// Cadastro de doador reutilizável: rotas /doadores, saveProfile no agendamento, gravação na confirmação,
// exclusão ligada ao agendamento e payload público.
let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", async () => ({
  db: () => prismaMock,
  dbUnscoped: (await import("../../../../test/publicTenantFake.ts")).dbUnscopedFake,
}));
vi.mock("../../infra/emailWorker.ts", () => ({ notifyEmailQueued: vi.fn() }));

const captacaoPublic = (await import("./captacaoPublic.ts")).default;
const { resetPublicRateLimits } = await import("./captacaoPublic.ts");
const { errorHandler } = await import("../../../../platform/http/errorHandler.ts");
const { generateToken, createCaptacaoHasher } = await import("../../infra/captacaoToken.ts");
const { setTransport } = await import("../../../../platform/mail/mailer.ts");

const MOUNT = "/api/public/captacao";
/** Rotas por empresa: slug da empresa no caminho (a empresa Padrão, id 1, no resolver de teste). */
const BASE = `${MOUNT}/e/padrao`;
const CPF = "52998224725";
const EMAIL = "maria@example.com";
const KEY = "k".repeat(40);
const hasher = createCaptacaoHasher(PEPPER);
let ipSeq = 0;
let ip = "";

function request(method: string, path: string, body?: unknown) {
  const a = new Hono();
  a.route(MOUNT, captacaoPublic);
  a.onError(errorHandler);
  return a.request(`${BASE}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  prismaMock = createPrismaMock();
  resetPublicRateLimits();
  ip = `10.7.0.${++ipSeq}`;
  process.env.CAPTACAO_PEPPER = PEPPER;
  process.env.CAPTACAO_DONOR_KEY = KEY;
  process.env.CAPTACAO_PUBLIC_BASE_URL = "https://site.example/agendamento/{token}";
  process.env.TRUST_PROXY_HOPS = "1";
  process.env.CAPTACAO_CAPTCHA_DISABLED = "true";
  process.env.NODE_ENV = "test";
  setTransport({ send: vi.fn(async () => {}) });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  prismaMock.captacaoEmailQuota.count.mockResolvedValue(0);
  prismaMock.captacaoEmailQuota.create.mockResolvedValue({ id: 1 });
  prismaMock.captacaoEmailOutbox.create.mockResolvedValue({ id: 1, status: "PENDING" });
  prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ requiredFields: { cpf: "REQUIRED", birthDate: "OPTIONAL" } }));
  prismaMock.captacaoQuestionario.findUnique.mockResolvedValue(questionarioRow());
  prismaMock.captacaoAgendamento.findMany.mockResolvedValue([]);
  prismaMock.$queryRaw.mockResolvedValue([{ id: 1 }]);
  prismaMock.captacaoAgendamento.create.mockImplementation(async ({ data }: any) => ({ id: 5, ...data }));
});

afterEach(() => {
  for (const k of ["CAPTACAO_DONOR_KEY", "CAPTACAO_PUBLIC_BASE_URL", "TRUST_PROXY_HOPS", "CAPTACAO_CAPTCHA_DISABLED"]) delete process.env[k];
  setTransport(undefined);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const codeBody = (o: Record<string, unknown> = {}) => ({ cpf: CPF, email: EMAIL, purpose: "PREFILL", captchaToken: "t", ...o });

describe("agenda pública", () => {
  it("expõe donorProfileEnabled conforme a chave", async () => {
    expect((await (await request("GET", "/agendas/doacao-sangue")).json()).donorProfileEnabled).toBe(true);
    delete process.env.CAPTACAO_DONOR_KEY;
    expect((await (await request("GET", "/agendas/doacao-sangue")).json()).donorProfileEnabled).toBe(false);
  });
});

describe("POST /doadores/codigo", () => {
  it("202 {ok:true} idêntico com e sem cadastro", async () => {
    prismaMock.captacaoDoador.findUnique.mockResolvedValue(null);
    const a = await request("POST", "/doadores/codigo", codeBody());
    prismaMock.captacaoDoador.findUnique.mockResolvedValue({ id: 3, email: EMAIL });
    const b = await request("POST", "/doadores/codigo", codeBody({ email: "outra@example.com" }));
    expect(a.status).toBe(202);
    expect(b.status).toBe(202);
    expect(await a.json()).toEqual({ ok: true });
    expect(await b.json()).toEqual({ ok: true });
    expect(a.headers.get("cache-control")).toBe("no-store");
  });

  it("recurso desligado => 503; corpo inválido/campo extra => 400", async () => {
    expect((await request("POST", "/doadores/codigo", codeBody({ extra: 1 }))).status).toBe(400);
    expect((await request("POST", "/doadores/codigo", codeBody({ cpf: "111" }))).status).toBe(400);
    delete process.env.CAPTACAO_DONOR_KEY;
    expect((await request("POST", "/doadores/codigo", codeBody())).status).toBe(503);
  });

  it("CAPTCHA obrigatório: sem bypass e sem segredo => 503 CAPTCHA_UNAVAILABLE", async () => {
    delete process.env.CAPTACAO_CAPTCHA_DISABLED;
    delete process.env.CAPTACAO_CAPTCHA_SECRET;
    const res = await request("POST", "/doadores/codigo", codeBody());
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("CAPTCHA_UNAVAILABLE");
  });

  it("limitador por lookup_key: 429 com Retry-After na 6ª tentativa do mesmo par, mesmo de outras redes", async () => {
    for (let i = 0; i < 5; i++) {
      ip = `10.8.0.${++ipSeq}`;
      expect((await request("POST", "/doadores/codigo", codeBody())).status).toBe(202);
    }
    ip = `10.8.0.${++ipSeq}`;
    const res = await request("POST", "/doadores/codigo", codeBody());
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBeTruthy();
  });

  it("limitador por rede: 429 depois de 10 pedidos da mesma rede", async () => {
    let last = 202;
    for (let i = 0; i < 11; i++) last = (await request("POST", "/doadores/codigo", codeBody({ email: `p${i}@example.com` }))).status;
    expect(last).toBe(429);
  });
});

describe("POST /doadores/verificar e /excluir", () => {
  it("falha => 400 INVALID_CODE genérico (sem cadastro)", async () => {
    prismaMock.captacaoDoador.findUnique.mockResolvedValue(null);
    for (const path of ["/doadores/verificar", "/doadores/excluir"]) {
      const res = await request("POST", path, { cpf: CPF, email: EMAIL, code: "123456" });
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe("INVALID_CODE");
    }
  });

  it("código com formato errado => 400 de validação; tentativas por par limitadas (429)", async () => {
    expect((await request("POST", "/doadores/verificar", { cpf: CPF, email: EMAIL, code: "12" })).status).toBe(400);
    prismaMock.captacaoDoador.findUnique.mockResolvedValue(null);
    let last = 0;
    for (let i = 0; i < 12; i++) {
      ip = `10.9.0.${++ipSeq}`;
      last = (await request("POST", "/doadores/verificar", { cpf: CPF, email: EMAIL, code: "123456" })).status;
    }
    expect(last).toBe(429);
  });

  it("sucesso: verificar devolve {donor} e excluir devolve {erased:true}", async () => {
    const { createDonorCipher } = await import("../../application/captacaoDonor.ts");
    const lk = hasher.donorLookupKey(CPF, EMAIL);
    const cipher = createDonorCipher(KEY);
    const row = { id: 3, lookupKey: lk, name: "Maria Silva", phoneEnc: cipher.encrypt("11999998888", `${lk}:phone`), birthDateEnc: null };
    prismaMock.captacaoDoador.findUnique.mockResolvedValue(row);
    prismaMock.captacaoDoador.update.mockResolvedValue({ id: 3 });
    prismaMock.captacaoDoador.deleteMany.mockResolvedValue({ count: 1 });
    prismaMock.captacaoDoadorCodigo.findFirst.mockImplementation(async ({ where }: any) => ({ id: 7, codeHash: hasher.donorCodeHash(3, where.purpose, "123456") }));
    prismaMock.captacaoDoadorCodigo.updateMany.mockResolvedValue({ count: 1 });
    const v = await request("POST", "/doadores/verificar", { cpf: CPF, email: EMAIL, code: "123456" });
    expect(v.status).toBe(200);
    expect(await v.json()).toEqual({ donor: { name: "Maria Silva", phone: "11999998888", birthDate: null } });
    const e = await request("POST", "/doadores/excluir", { cpf: CPF, email: EMAIL, code: "123456" });
    expect(e.status).toBe(200);
    expect(await e.json()).toEqual({ erased: true });
  });
});

describe("saveProfile no agendamento", () => {
  const book = (body: unknown) => request("POST", "/agendas/doacao-sangue/agendamentos", body);
  const withProfile = (o: Record<string, unknown> = {}) =>
    appointmentBody({ donor: { name: "Maria Silva", email: EMAIL, cpf: CPF, birthDate: "1990-05-01" }, saveProfile: true, ...o });

  it("EMAIL_CONFIRM: grava só a intenção; NADA no cadastro na criação", async () => {
    expect((await book(withProfile())).status).toBe(201);
    const data = prismaMock.captacaoAgendamento.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ saveProfile: true });
    expect(data.profileConsentSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(prismaMock.captacaoDoador.upsert).not.toHaveBeenCalled();
  });

  it("sem a caixa, sem CPF ou menor: save_profile false", async () => {
    await book(appointmentBody({ donor: { name: "Maria Silva", email: EMAIL, cpf: CPF } }));
    await book(withProfile({ donor: { name: "Maria Silva", email: EMAIL, cpf: CPF, birthDate: "2015-01-01" } }));
    for (const call of prismaMock.captacaoAgendamento.create.mock.calls) expect(call[0].data.saveProfile).toBe(false);
  });

  it("recurso desligado => 400 com erro no campo saveProfile", async () => {
    delete process.env.CAPTACAO_DONOR_KEY;
    const res = await book(withProfile());
    expect(res.status).toBe(400);
    expect((await res.json()).fields).toHaveProperty("saveProfile");
  });

  it("NOTIFY_ONLY ou OFF (e-mail não verificado) com saveProfile => 400 no campo saveProfile; nada gravado", async () => {
    for (const policy of [POLICY.notifyRequired, POLICY.off]) {
      prismaMock.captacaoAgenda.findUnique.mockResolvedValue(
        agendaRow({ ...policy, requiredFields: { cpf: "REQUIRED" }, publishedQuestionnaireId: null }),
      );
      const body: any = policy === POLICY.off ? { ...appointmentBodyNoEmail(), saveProfile: true } : { ...withProfile({ captchaToken: "tok" }) };
      delete body.answers;
      delete body.healthConsent;
      if (body.donor.birthDate) delete body.donor.birthDate;
      const res = await book(body);
      expect(res.status).toBe(400);
      expect((await res.json()).fields).toHaveProperty("saveProfile");
    }
    expect(prismaMock.captacaoDoador.upsert).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
  });

  it("agenda pública: donorProfileEnabled só em EMAIL_CONFIRM (false em NOTIFY_ONLY, sem CPF ou sem chave)", async () => {
    const flag = async () => (await (await request("GET", "/agendas/doacao-sangue")).json()).donorProfileEnabled;
    expect(await flag()).toBe(true);
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ ...POLICY.notifyRequired, requiredFields: { cpf: "REQUIRED" } }));
    expect(await flag()).toBe(false);
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ requiredFields: {} }));
    expect(await flag()).toBe(false);
  });
});

describe("confirmação e exclusão do agendamento", () => {
  const token = generateToken();
  const row = (o: Record<string, unknown> = {}) => ({
    id: 5,
    agendaId: 1,
    status: "PENDENTE_CONFIRMACAO",
    slotStart: new Date(SLOT),
    slotDate: new Date("2026-11-03T00:00:00Z"),
    confirmExpiresAt: new Date(NOW.getTime() + 600_000),
    donorName: "Maria Silva",
    donorEmail: EMAIL,
    donorCpf: CPF,
    donorPhone: null,
    donorBirthDate: new Date("1990-05-01T00:00:00Z"),
    confirmedAt: NOW,
    saveProfile: true,
    profileConsentSha256: "a".repeat(64),
    guardianConsentAt: null,
    anonymizedAt: null,
    agenda: { slug: "doacao-sangue", name: "Doação", timezone: "America/Sao_Paulo", instructions: null, confirmedSubject: null, confirmedBody: null },
    ...o,
  });

  it("confirmar com save_profile grava (UPSERT) o cadastro; sem save_profile não grava", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(row());
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.captacaoDoador.upsert.mockResolvedValue({ id: 3 });
    expect((await request("POST", `/agendamentos/${token}/confirmar`, {})).status).toBe(200);
    const arg = prismaMock.captacaoDoador.upsert.mock.calls[0][0];
    expect(arg.update).toEqual(expect.objectContaining({ name: "Maria Silva" }));
    expect(JSON.stringify(arg)).not.toMatch(/resposta|health/i);

    prismaMock.captacaoDoador.upsert.mockClear();
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(row({ saveProfile: false }));
    await request("POST", `/agendamentos/${token}/confirmar`, {});
    expect(prismaMock.captacaoDoador.upsert).not.toHaveBeenCalled();
  });

  it("excluir o agendamento apaga também o cadastro do par", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(row({ status: "COMPARECEU", slotStart: new Date("2026-11-01T12:00:00Z") }));
    prismaMock.$queryRaw.mockResolvedValue([{ id: 5 }]);
    prismaMock.captacaoDoador.deleteMany.mockResolvedValue({ count: 1 });
    prismaMock.captacaoResposta.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.captacaoEmailOutbox.updateMany.mockResolvedValue({ count: 0 });
    expect((await request("POST", `/agendamentos/${token}/excluir`, {})).status).toBe(200);
    expect(prismaMock.captacaoDoador.deleteMany).toHaveBeenCalledWith({ where: { lookupKey: hasher.donorLookupKey(CPF, EMAIL) } });
  });
});

describe("POST /doador/aptidao-tempo", () => {
  const BODY = { nome: "Maria da Silva", birthDate: "1990-05-10", cpf: CPF };
  it("valida o corpo (400) e responde 200 sem Hemovida configurado", async () => {
    expect((await request("POST", "/doador/aptidao-tempo", { nome: "M", birthDate: "x" })).status).toBe(400);
    const res = await request("POST", "/doador/aptidao-tempo", BODY);
    expect(res.status).toBe(200);
    expect((await res.json()).found).toBe(false);
  });
  it("limita a 10 consultas por IP", async () => {
    for (let i = 0; i < 10; i++) await request("POST", "/doador/aptidao-tempo", BODY);
    expect((await request("POST", "/doador/aptidao-tempo", BODY)).status).toBe(429);
  });
});
