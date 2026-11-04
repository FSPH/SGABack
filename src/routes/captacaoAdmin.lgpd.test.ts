import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { createPrismaMock } from "../test/prismaMock.ts";
import { NOW, PEPPER, PRIVACY_NOTICE, agendaRow } from "../test/captacaoFixtures.ts";

// Correções LGPD/segurança no admin: aviso obrigatório, versão do consentimento, auditoria persistente,
// busca por titular, cancelamento em lote por ipHash e bodyLimit.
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
const { noticeSha256 } = await import("../services/captacaoConsent.ts");
const { createCaptacaoHasher } = await import("../services/captacaoToken.ts");

const BASE = "/api/admin/captacao";

function call(method: string, path: string, body?: unknown) {
  const a = new Hono();
  a.route(BASE, captacaoAdmin);
  a.onError(errorHandler);
  return a.request(`${BASE}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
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

const auditRows = () => prismaMock.captacaoAuditLog.createMany.mock.calls.flatMap((c: any) => c[0].data);

const listRow = {
  id: 5,
  agendaId: 1,
  slotStart: new Date("2026-11-03T12:00:00Z"),
  slotDate: new Date("2026-11-03T00:00:00Z"),
  status: "AGENDADO",
  donorName: "Maria",
  donorEmail: "maria@example.com",
  donorPhone: null,
  donorCpf: "12345678909",
  createdAt: NOW,
  cancelledAt: null,
  anonymizedAt: null,
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  prismaMock = createPrismaMock();
  setTransport(null);
  notifyEmailQueued.mockReset();
  process.env.CAPTACAO_PEPPER = PEPPER;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  prismaMock.unit.findUnique.mockResolvedValue({ id: 1, isActive: true });
  prismaMock.service.findUnique.mockResolvedValue({ id: 2, unitId: 1, isActive: true });
  prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow());
  prismaMock.captacaoAgenda.update.mockImplementation(async ({ data }: any) => ({ ...agendaRow(), ...data }));
  // Como o banco: coluna não informada nasce null
  prismaMock.captacaoAgenda.create.mockImplementation(async ({ data }: any) => ({
    ...agendaRow(),
    id: 3,
    privacyNotice: null,
    healthConsentText: null,
    ...data,
  }));
  prismaMock.captacaoConsentVersion.findUnique.mockResolvedValue(null);
  prismaMock.captacaoConsentVersion.findMany.mockResolvedValue([{ version: "v1" }]);
  prismaMock.$queryRaw.mockResolvedValue([{ id: 1 }]);
  prismaMock.captacaoResposta.deleteMany.mockResolvedValue({ count: 0 });
  prismaMock.captacaoEmailOutbox.updateMany.mockResolvedValue({ count: 0 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setTransport(undefined);
});

describe("aviso de privacidade obrigatório em agenda ACTIVE (estado final)", () => {
  it("criar ACTIVE sem aviso ou com aviso curto => 400 fields.privacyNotice, nada gravado", async () => {
    const none = await call("POST", "/agendas", { ...validAgenda, status: "ACTIVE" });
    expect(none.status).toBe(400);
    expect((await none.json()).fields.privacyNotice).toMatch(/exige aviso/);
    const short = await call("POST", "/agendas", { ...validAgenda, status: "ACTIVE", privacyNotice: "Curto demais" });
    expect(short.status).toBe(400);
    expect((await short.json()).fields.privacyNotice).toMatch(/200/);
    expect(prismaMock.captacaoAgenda.create).not.toHaveBeenCalled();
  });

  it("criar ACTIVE com aviso: agenda e 1ª versão do consentimento na MESMA transação", async () => {
    const res = await call("POST", "/agendas", { ...validAgenda, status: "ACTIVE", privacyNotice: PRIVACY_NOTICE });
    expect(res.status).toBe(201);
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(prismaMock.captacaoConsentVersion.create.mock.calls[0][0].data).toEqual({
      agendaId: 3,
      kind: "PRIVACY",
      version: "v1",
      noticeText: PRIVACY_NOTICE,
      noticeSha256: noticeSha256(PRIVACY_NOTICE),
      createdAt: NOW,
    });
  });

  it("criar DRAFT sem aviso é permitido (sem versão gravada)", async () => {
    expect((await call("POST", "/agendas", validAgenda)).status).toBe(201);
    expect(prismaMock.captacaoConsentVersion.create).not.toHaveBeenCalled();
  });

  it("atualizar: ativar rascunho sem aviso, ou apagar o aviso de uma ACTIVE => 400; inativar com aviso curto ok", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ status: "DRAFT", privacyNotice: null }));
    const activate = await call("PUT", "/agendas/1", { status: "ACTIVE" });
    expect(activate.status).toBe(400);
    expect((await activate.json()).fields).toEqual({ privacyNotice: expect.stringMatching(/exige aviso/) });

    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow());
    const wipe = await call("PUT", "/agendas/1", { privacyNotice: null });
    expect(wipe.status).toBe(400);
    expect(prismaMock.captacaoAgenda.update).not.toHaveBeenCalled();

    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ privacyNotice: "legado curto" }));
    expect((await call("PUT", "/agendas/1", { status: "INACTIVE" })).status).toBe(200);
  });

  it("atualização roda com a agenda travada (FOR UPDATE) e relê o estado dentro da transação", async () => {
    expect((await call("PUT", "/agendas/1", { name: "Outro nome" })).status).toBe(200);
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prismaMock.captacaoAgenda.update.mock.calls[0][0]).toEqual({ where: { id: 1 }, data: { name: "Outro nome" } });
    expect(prismaMock.captacaoConsentVersion.create).not.toHaveBeenCalled();
  });
});

describe("prova de consentimento: texto mudou => versão sobe", () => {
  const NEW_NOTICE = `${PRIVACY_NOTICE} Atualizado.`;

  it("mudou o texto sem trocar a versão: v1 -> v2 automático e versão nova gravada (imutável)", async () => {
    const res = await call("PUT", "/agendas/1", { privacyNotice: NEW_NOTICE });
    expect(res.status).toBe(200);
    expect((await res.json()).consentVersion).toBe("v2");
    expect(prismaMock.captacaoAgenda.update.mock.calls[0][0].data).toEqual({ privacyNotice: NEW_NOTICE, consentVersion: "v2" });
    expect(prismaMock.captacaoConsentVersion.create.mock.calls[0][0].data).toMatchObject({
      agendaId: 1,
      version: "v2",
      noticeText: NEW_NOTICE,
      noticeSha256: noticeSha256(NEW_NOTICE),
    });
  });

  it("mesmo texto: sem bump; versão explícita nova: respeitada e gravada", async () => {
    await call("PUT", "/agendas/1", { privacyNotice: PRIVACY_NOTICE });
    expect(prismaMock.captacaoAgenda.update.mock.calls[0][0].data).toEqual({ privacyNotice: PRIVACY_NOTICE });
    expect(prismaMock.captacaoConsentVersion.create).not.toHaveBeenCalled();

    await call("PUT", "/agendas/1", { privacyNotice: NEW_NOTICE, consentVersion: "2026-11" });
    expect(prismaMock.captacaoAgenda.update.mock.calls[1][0].data).toEqual({ privacyNotice: NEW_NOTICE, consentVersion: "2026-11" });
    expect(prismaMock.captacaoConsentVersion.create.mock.calls[0][0].data.version).toBe("2026-11");
  });

  it("versão já usada com outro texto => 409 CONSENT_VERSION_TAKEN, agenda intacta", async () => {
    prismaMock.captacaoConsentVersion.findUnique.mockResolvedValue({ version: "v0", noticeSha256: noticeSha256("antigo") });
    const res = await call("PUT", "/agendas/1", { privacyNotice: NEW_NOTICE, consentVersion: "v0" });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("CONSENT_VERSION_TAKEN");
    expect(prismaMock.captacaoAgenda.update).not.toHaveBeenCalled();
  });
});

describe("auditoria persistente (só ids, sem PII)", () => {
  it("listar grava LIST_APPOINTMENTS; detalhe grava VIEW_APPOINTMENT e mostra sameIpActive sem expor o ipHash", async () => {
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([listRow]);
    prismaMock.captacaoAgendamento.count.mockResolvedValue(1);
    expect((await call("GET", "/agendas/1/agendamentos")).status).toBe(200);

    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue({
      ...listRow,
      ipHash: "i".repeat(64),
      donorBirthDate: null,
      consentVersion: "v1",
      consentNoticeSha256: "c".repeat(64),
      consentAt: NOW,
      questionario: null,
      respostas: [],
      emails: [],
    });
    prismaMock.captacaoAgendamento.count.mockResolvedValue(3);
    const res = await call("GET", "/agendamentos/5");
    const body = await res.json();
    expect(body).toMatchObject({ sameIpActive: 3, consentNoticeSha256: "c".repeat(64) });
    expect(JSON.stringify(body)).not.toContain("i".repeat(64));
    // Ativos = AGENDADO + pendentes de confirmação ainda no prazo
    expect(prismaMock.captacaoAgendamento.count.mock.calls.at(-1)[0].where).toEqual({
      agendaId: 1,
      ipHash: "i".repeat(64),
      OR: [{ status: "AGENDADO" }, { status: "PENDENTE_CONFIRMACAO", confirmExpiresAt: { gt: NOW } }],
      slotStart: { gt: NOW },
      id: { not: 5 },
    });
    expect(auditRows()).toEqual([
      { userId: 42, action: "LIST_APPOINTMENTS", agendaId: 1, agendamentoId: null, at: NOW },
      { userId: 42, action: "VIEW_APPOINTMENT", agendaId: 1, agendamentoId: 5, at: NOW },
    ]);
    expect(JSON.stringify(auditRows())).not.toMatch(/Maria|maria@|12345678909/);
  });

  it("detalhe sem ipHash: sameIpActive 0 sem consultar", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue({ ...listRow, ipHash: null, questionario: null, respostas: [], emails: [] });
    expect((await (await call("GET", "/agendamentos/5")).json()).sameIpActive).toBe(0);
    expect(prismaMock.captacaoAgendamento.count).not.toHaveBeenCalled();
  });

  it("falha ao gravar a auditoria => 500 (fail-closed: sem trilha, sem dado)", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue({ ...listRow, ipHash: null, questionario: null, respostas: [], emails: [] });
    prismaMock.captacaoAuditLog.createMany.mockRejectedValueOnce(new Error("db down"));
    expect((await call("GET", "/agendamentos/5")).status).toBe(500);
  });

  it("presença, anonimização e reenvio também auditam", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValueOnce(listRow);
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValueOnce({ count: 1 });
    expect((await call("PATCH", "/agendamentos/5/status", { status: "FALTOU" })).status).toBe(200);

    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue({ ...listRow, status: "COMPARECEU" });
    prismaMock.$queryRaw.mockResolvedValueOnce([{ id: 5 }]);
    expect((await call("DELETE", "/agendamentos/5")).status).toBe(200);
    prismaMock.$queryRaw.mockResolvedValueOnce([]); // já anonimizado: não audita de novo
    expect((await call("DELETE", "/agendamentos/5")).status).toBe(200);

    setTransport({ send: vi.fn(async () => {}) });
    prismaMock.captacaoEmailOutbox.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.captacaoEmailOutbox.findUnique.mockResolvedValueOnce({ id: 9, status: "PENDING", agendamentoId: 5 });
    expect((await call("POST", "/emails/9/reenviar")).status).toBe(200);

    expect(auditRows().map((r: any) => [r.action, r.agendamentoId])).toEqual([
      ["SET_ATTENDANCE", 5],
      ["ANONYMIZE_APPOINTMENT", 5],
      ["RESEND_EMAIL", 5],
    ]);
    expect(auditRows()[0].agendaId).toBe(1);
  });
});

describe("POST /agendamentos/busca (titular em todas as agendas)", () => {
  const hasher = createCaptacaoHasher(PEPPER);
  const found = { ...listRow, agenda: { slug: "doacao-sangue", name: "Doação de sangue" } };

  it("por CPF: filtra pela personKey (HMAC) ou CPF gravado, em todas as agendas; CPF mascarado; auditoria sem o termo", async () => {
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([found]);
    const res = await call("POST", "/agendamentos/busca", { cpf: "123.456.789-09" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({ id: 5, donorCpf: "***.456.789-**", agenda: { slug: "doacao-sangue" } });
    const args = prismaMock.captacaoAgendamento.findMany.mock.calls[0][0];
    expect(args.where).toEqual({
      anonymizedAt: null,
      OR: [{ personKey: { in: [hasher.personKey({ cpf: "12345678909", email: "" })] } }, { donorCpf: "12345678909" }],
    });
    expect(args.where).not.toHaveProperty("agendaId");
    expect(args.take).toBe(100);
    expect(auditRows()).toEqual([{ userId: 42, action: "PERSON_SEARCH", agendaId: 1, agendamentoId: 5, at: NOW }]);
    expect(JSON.stringify(auditRows())).not.toContain("12345678909");
  });

  it("por e-mail: personKey do e-mail ou e-mail gravado; sem resultado ainda audita a busca", async () => {
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([]);
    const res = await call("POST", "/agendamentos/busca", { email: "Maria@Example.com" });
    expect(res.status).toBe(200);
    expect(prismaMock.captacaoAgendamento.findMany.mock.calls[0][0].where.OR).toEqual([
      { personKey: { in: [hasher.personKey({ email: "maria@example.com" })] } },
      { donorEmail: "maria@example.com" },
    ]);
    expect(auditRows()).toEqual([{ userId: 42, action: "PERSON_SEARCH", agendaId: null, agendamentoId: null, at: NOW }]);
  });

  it("400 sem termo / com os dois; 503 sem CAPTACAO_PEPPER; termo nunca vai na URL (POST)", async () => {
    expect((await call("POST", "/agendamentos/busca", {})).status).toBe(400);
    expect((await call("POST", "/agendamentos/busca", { cpf: "12345678909", email: "a@b.co" })).status).toBe(400);
    delete process.env.CAPTACAO_PEPPER;
    const res = await call("POST", "/agendamentos/busca", { cpf: "12345678909" });
    expect(res.status).toBe(503);
    expect(prismaMock.captacaoAgendamento.findMany).not.toHaveBeenCalled();
    expect((await call("GET", "/agendamentos/busca")).status).toBe(400); // GET cai em /:id (id inválido)
  });
});

describe("POST /agendamentos/:id/cancelar-mesmo-ip (abuso)", () => {
  it("cancela os AGENDADO futuros da agenda com o mesmo ipHash e audita cada um", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValueOnce({ ...listRow, ipHash: "i".repeat(64) });
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([{ id: 5 }, { id: 6 }, { id: 7 }]);
    prismaMock.captacaoAgendamento.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 }); // 7 foi cancelado por outro caminho no meio
    prismaMock.captacaoAgendamento.findUnique
      .mockResolvedValueOnce({ ...listRow, id: 5, status: "CANCELADO" })
      .mockResolvedValueOnce({ ...listRow, id: 6, status: "CANCELADO" })
      .mockResolvedValueOnce({ ...listRow, id: 7, status: "CANCELADO" });
    const res = await call("POST", "/agendamentos/5/cancelar-mesmo-ip");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ cancelled: 2, ids: [5, 6] });
    expect(prismaMock.captacaoAgendamento.findMany.mock.calls[0][0]).toMatchObject({
      where: {
        agendaId: 1,
        ipHash: "i".repeat(64),
        OR: [{ status: "AGENDADO" }, { status: "PENDENTE_CONFIRMACAO", confirmExpiresAt: { gt: NOW } }],
        slotStart: { gt: NOW },
      },
      take: 200,
    });
    expect(auditRows().map((r: any) => [r.action, r.agendaId, r.agendamentoId])).toEqual([
      ["BULK_CANCEL_BY_IP", 1, 5],
      ["BULK_CANCEL_BY_IP", 1, 6],
    ]);
  });

  it("sem ipHash: nada a cancelar; inexistente 404", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValueOnce({ ...listRow, ipHash: null });
    expect(await (await call("POST", "/agendamentos/5/cancelar-mesmo-ip")).json()).toEqual({ cancelled: 0, ids: [] });
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValueOnce(null);
    expect((await call("POST", "/agendamentos/5/cancelar-mesmo-ip")).status).toBe(404);
  });
});

describe("bodyLimit do router admin", () => {
  it("413 acima de 256 KB", async () => {
    const res = await call("PUT", "/agendas/1", { name: "x".repeat(257 * 1024) });
    expect(res.status).toBe(413);
    expect((await res.json()).code).toBe("PAYLOAD_TOO_LARGE");
    expect(prismaMock.captacaoAgenda.update).not.toHaveBeenCalled();
  });
});
