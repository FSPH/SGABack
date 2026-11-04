import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { createPrismaMock } from "../test/prismaMock.ts";
import { GUARDIAN_CONSENT_TEXT, HEALTH_CONSENT_TEXT, NOW, PEPPER, PRIVACY_NOTICE, agendaRow } from "../test/captacaoFixtures.ts";

// Admin, decisões A–C: faixa etária por agenda, textos de consentimento de saúde/responsável
// (obrigatórios em ACTIVE, versionados) e os status PENDENTE_CONFIRMACAO/EXPIRADO.
let prismaMock: any = createPrismaMock();
vi.mock("../lib/prisma.ts", () => ({ db: () => prismaMock }));
vi.mock("../utils/authMiddleware.ts", () => ({
  default: async (c: any, next: any) => {
    c.set("user", { id: 42 });
    await next();
  },
}));
vi.mock("../utils/requireAdmin.ts", () => ({
  default: async (_c: any, next: any) => next(),
  requireCaptacao: async (_c: any, next: any) => next(),
  requireCaptacaoByLevel: () => async (c: any, next: any) => {
    c.set("captacaoLevel", "gestao");
    await next();
  },
}));
const notifyEmailQueued = vi.fn();
vi.mock("../services/emailWorker.ts", () => ({ notifyEmailQueued: (id: unknown) => notifyEmailQueued(id) }));

const captacaoAdmin = (await import("./captacaoAdmin.ts")).default;
const { errorHandler } = await import("../utils/errorHandler.ts");
const { setTransport } = await import("../services/mailer.ts");

const BASE = "/api/admin/captacao";
const MINUTE = 60_000;

function call(method: string, path: string, body?: unknown) {
  const a = new Hono();
  a.route(BASE, captacaoAdmin);
  a.onError(errorHandler);
  return a.request(`${BASE}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const validAgenda = {
  slug: "doacao-sangue",
  name: "Doação de sangue",
  unitId: 1,
  serviceId: 2,
  slotIntervalMinutes: 30,
  slotCapacity: 2,
  consentVersion: "v1",
};

const pendingRow = (overrides: Record<string, unknown> = {}) => ({
  id: 5,
  agendaId: 1,
  slotStart: new Date("2026-11-03T12:00:00Z"),
  slotDate: new Date("2026-11-03T00:00:00Z"),
  status: "PENDENTE_CONFIRMACAO",
  confirmExpiresAt: new Date(NOW.getTime() + 10 * MINUTE),
  confirmedAt: null,
  donorName: "Maria",
  donorEmail: "maria@example.com",
  donorPhone: null,
  donorCpf: null,
  createdAt: NOW,
  cancelledAt: null,
  anonymizedAt: null,
  ipHash: null,
  ...overrides,
});

const createdData = () => prismaMock.captacaoAgenda.create.mock.calls[0][0].data;
const consentKinds = () => prismaMock.captacaoConsentVersion.create.mock.calls.map((c: any) => [c[0].data.kind, c[0].data.version]);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  prismaMock = createPrismaMock();
  setTransport({ send: vi.fn(async () => {}) });
  notifyEmailQueued.mockReset();
  process.env.CAPTACAO_PEPPER = PEPPER;
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  prismaMock.unit.findUnique.mockResolvedValue({ id: 1, isActive: true });
  prismaMock.service.findUnique.mockResolvedValue({ id: 2, unitId: 1, isActive: true });
  prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow());
  prismaMock.captacaoAgenda.update.mockImplementation(async ({ data }: any) => ({ ...agendaRow(), ...data }));
  prismaMock.captacaoAgenda.create.mockImplementation(async ({ data }: any) => ({
    ...agendaRow(),
    id: 3,
    privacyNotice: null,
    healthConsentText: null,
    guardianConsentText: null,
    publishedQuestionnaireId: null,
    ...data,
  }));
  prismaMock.captacaoConsentVersion.findUnique.mockResolvedValue(null);
  prismaMock.captacaoConsentVersion.findMany.mockResolvedValue([{ version: "v1" }]);
  prismaMock.$queryRaw.mockResolvedValue([{ id: 1 }]);
  prismaMock.captacaoResposta.deleteMany.mockResolvedValue({ count: 0 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setTransport(undefined);
});

describe("agenda: faixa etária e menores", () => {
  it("minAge > maxAge, fora de 0..120 ou não inteiro => 400 com fields", async () => {
    const inverted = await call("POST", "/agendas", { ...validAgenda, minAge: 60, maxAge: 18 });
    expect(inverted.status).toBe(400);
    expect((await inverted.json()).fields.maxAge).toMatch(/menor ou igual/);
    const range = await call("POST", "/agendas", { ...validAgenda, minAge: -1, maxAge: 121 });
    expect(Object.keys((await range.json()).fields)).toEqual(expect.arrayContaining(["minAge", "maxAge"]));
    expect((await call("POST", "/agendas", { ...validAgenda, minAge: 17.5 })).status).toBe(400);
    expect(prismaMock.captacaoAgenda.create).not.toHaveBeenCalled();
  });

  it("com limite de idade a data de nascimento é gravada como REQUIRED (mesmo pedida como OPTIONAL)", async () => {
    const res = await call("POST", "/agendas", { ...validAgenda, minAge: 18, maxAge: 69, requiredFields: { birthDate: "OPTIONAL", cpf: "OPTIONAL" } });
    expect(res.status).toBe(201);
    expect(createdData()).toMatchObject({ minAge: 18, maxAge: 69, acceptsMinors: false, requiredFields: { birthDate: "REQUIRED", cpf: "OPTIONAL" } });
    const body = await res.json();
    expect(body).toMatchObject({ minAge: 18, maxAge: 69, acceptsMinors: false, requiredFields: { birthDate: "REQUIRED" } });
  });

  it("ACTIVE que aceita menores (acceptsMinors ou minAge < 18) exige guardianConsentText", async () => {
    const base = { ...validAgenda, status: "ACTIVE", privacyNotice: PRIVACY_NOTICE };
    for (const extra of [{ acceptsMinors: true }, { minAge: 16 }]) {
      const res = await call("POST", "/agendas", { ...base, ...extra });
      expect(res.status).toBe(400);
      expect((await res.json()).fields.guardianConsentText).toMatch(/responsável/);
    }
    const ok = await call("POST", "/agendas", { ...base, minAge: 16, guardianConsentText: GUARDIAN_CONSENT_TEXT });
    expect(ok.status).toBe(201);
    // Texto do responsável versionado junto com o aviso (mesma consentVersion)
    expect(consentKinds()).toEqual([
      ["PRIVACY", "v1"],
      ["GUARDIAN", "v1"],
    ]);
  });

  it("update valida a faixa no estado final (patch mesclado com o atual)", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ minAge: 18, maxAge: 30 }));
    const res = await call("PUT", "/agendas/1", { minAge: 40 });
    expect(res.status).toBe(400);
    expect((await res.json()).fields.maxAge).toBeTruthy();
    expect(prismaMock.captacaoAgenda.update).not.toHaveBeenCalled();
  });

  it("update que liga a política de idade normaliza requiredFields; patch sem mexer em idade não reescreve", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ requiredFields: { cpf: "OPTIONAL" } }));
    expect((await call("PUT", "/agendas/1", { maxAge: 69 })).status).toBe(200);
    expect(prismaMock.captacaoAgenda.update.mock.calls[0][0].data).toEqual({
      maxAge: 69,
      requiredFields: { cpf: "OPTIONAL", birthDate: "REQUIRED" },
    });

    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ maxAge: 69, requiredFields: { birthDate: "REQUIRED" } }));
    expect((await call("PUT", "/agendas/1", { name: "Doação" })).status).toBe(200);
    expect(prismaMock.captacaoAgenda.update.mock.calls[1][0].data).toEqual({ name: "Doação" });
  });
});

describe("agenda: consentimento de dados de saúde", () => {
  it("ACTIVE com questionário publicado sem healthConsentText => 400", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ healthConsentText: null, status: "DRAFT" }));
    const res = await call("PUT", "/agendas/1", { status: "ACTIVE" });
    expect(res.status).toBe(400);
    expect((await res.json()).fields.healthConsentText).toMatch(/saúde/);
  });

  it("mudar só o texto de saúde sobe a versão (v1 -> v2) e grava PRIVACY e HEALTH na versão nova", async () => {
    const res = await call("PUT", "/agendas/1", { healthConsentText: "Novo texto de saúde" });
    expect(res.status).toBe(200);
    expect(prismaMock.captacaoAgenda.update.mock.calls[0][0].data).toEqual({ healthConsentText: "Novo texto de saúde", consentVersion: "v2" });
    expect(consentKinds()).toEqual([
      ["PRIVACY", "v2"],
      ["HEALTH", "v2"],
    ]);
    expect(prismaMock.captacaoConsentVersion.create.mock.calls[1][0].data.noticeText).toBe("Novo texto de saúde");
  });

  it("publicar questionário em agenda ACTIVE sem healthConsentText => 400; com texto segue", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ publishedQuestionnaireId: null, healthConsentText: null }));
    const res = await call("POST", "/agendas/1/questionario/publicar");
    expect(res.status).toBe(400);
    expect((await res.json()).fields.healthConsentText).toBeTruthy();
    expect(prismaMock.captacaoQuestionario.findFirst).not.toHaveBeenCalled();

    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ publishedQuestionnaireId: null, healthConsentText: HEALTH_CONSENT_TEXT }));
    prismaMock.captacaoQuestionario.findFirst.mockResolvedValue(null);
    const next = await call("POST", "/agendas/1/questionario/publicar");
    expect((await next.json()).code).toBe("NO_DRAFT");
  });

  it("rascunho pode publicar sem o texto (exigido só ao ativar)", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ status: "DRAFT", publishedQuestionnaireId: null, healthConsentText: null }));
    prismaMock.captacaoQuestionario.findFirst.mockResolvedValue(null);
    expect((await (await call("POST", "/agendas/1/questionario/publicar")).json()).code).toBe("NO_DRAFT");
  });
});

describe("agendamentos: PENDENTE_CONFIRMACAO / EXPIRADO no admin", () => {
  it("lista filtra por PENDENTE_CONFIRMACAO e EXPIRADO; pendente vencido aparece EXPIRADO; prazos expostos", async () => {
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([pendingRow(), pendingRow({ id: 6, confirmExpiresAt: new Date(NOW.getTime() - 1) })]);
    prismaMock.captacaoAgendamento.count.mockResolvedValue(2);
    const res = await call("GET", "/agendas/1/agendamentos?status=PENDENTE_CONFIRMACAO");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(prismaMock.captacaoAgendamento.findMany.mock.calls[0][0].where).toMatchObject({ status: "PENDENTE_CONFIRMACAO" });
    expect(body.items.map((i: any) => i.status)).toEqual(["PENDENTE_CONFIRMACAO", "EXPIRADO"]);
    expect(body.items[0].confirmExpiresAt).toBe(new Date(NOW.getTime() + 10 * MINUTE).toISOString());
    expect((await call("GET", "/agendas/1/agendamentos?status=EXPIRADO")).status).toBe(200);
  });

  it("detalhe expõe prazos e provas de consentimento de saúde/responsável", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue({
      ...pendingRow({ status: "AGENDADO", confirmedAt: NOW }),
      donorBirthDate: null,
      consentVersion: "v1",
      consentNoticeSha256: "c".repeat(64),
      consentAt: NOW,
      healthConsentAt: NOW,
      healthConsentSha256: "h".repeat(64),
      guardianConsentAt: null,
      guardianConsentSha256: null,
      questionario: null,
      respostas: [],
      emails: [],
    });
    const body = await (await call("GET", "/agendamentos/5")).json();
    expect(body).toMatchObject({
      status: "AGENDADO",
      healthConsentSha256: "h".repeat(64),
      guardianConsentAt: null,
      confirmedAt: NOW.toISOString(),
    });
    expect(body.healthConsentAt).toBe(NOW.toISOString());
  });

  it("presença em pendente => 409 INVALID_TRANSITION", async () => {
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(pendingRow());
    const res = await call("PATCH", "/agendamentos/5/status", { status: "COMPARECEU" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "INVALID_TRANSITION", error: expect.stringMatching(/confirmado/) });
  });

  it("anonimizar pendente no prazo e futuro => 409 CANCEL_FIRST; vencido pode", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(pendingRow());
    expect((await (await call("DELETE", "/agendamentos/5")).json()).code).toBe("CANCEL_FIRST");

    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(pendingRow({ confirmExpiresAt: new Date(NOW.getTime() - 1) }));
    prismaMock.$queryRaw.mockResolvedValue([{ id: 5 }]);
    expect((await call("DELETE", "/agendamentos/5")).status).toBe(200);
  });

  it("admin cancela pendente: CANCELADO, sem e-mail de cancelamento (endereço não verificado)", async () => {
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue({
      ...pendingRow({ status: "CANCELADO" }),
      agenda: { slug: "doacao-sangue", name: "Doação de sangue", timezone: "America/Sao_Paulo", instructions: null },
    });
    const res = await call("POST", "/agendamentos/5/cancelar");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: 5, status: "CANCELADO", alreadyCancelled: false });
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
  });
});
