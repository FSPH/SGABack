import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { createPrismaMock } from "../../../../test/prismaMock.ts";
import { NOW, PEPPER } from "../../../../test/captacaoFixtures.ts";

// GET /agendamentos/calendario/{resumo,itens} (só Gestão). Auth/RBAC simulados; guard real em captacaoAdmin.rbac.test.ts.
let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));
vi.mock("../../../../platform/auth/authMiddleware.ts", () => ({
  default: async (c: any, next: any) => {
    c.set("user", { id: 42 });
    await next();
  },
}));
const guard = vi.hoisted(() => ({ level: "gestao" as "gestao" | "atendimento" }));
vi.mock("../../../../platform/auth/requireAdmin.ts", () => ({
  default: async (_c: any, next: any) => next(),
}));
vi.mock("../captacaoAuth.ts", () => ({
  requireCaptacao: async (_c: any, next: any) => next(),
  requireCaptacaoByLevel: () => async (c: any, next: any) => {
    c.set("captacaoLevel", guard.level);
    await next();
  },
}));

const captacaoAdmin = (await import("./captacaoAdmin.ts")).default;
const { errorHandler } = await import("../../../../platform/http/errorHandler.ts");

const BASE = "/api/admin/captacao";
const app = () => {
  const a = new Hono();
  a.route(BASE, captacaoAdmin);
  a.onError(errorHandler);
  return a;
};
const call = (path: string) => app().request(`${BASE}${path}`, { method: "GET" });

const day = (d: string) => new Date(`${d}T00:00:00Z`);
const g = (d: string, status: string, n: number) => ({ slotDate: day(d), status, _count: { _all: n } });
const row = (overrides: Record<string, unknown> = {}) => ({
  id: 5,
  agendaId: 1,
  slotStart: new Date("2026-11-03T12:00:00Z"),
  slotDate: day("2026-11-03"),
  status: "AGENDADO",
  donorName: "Maria Silva",
  donorEmail: "maria@example.com",
  donorPhone: "11999998888",
  donorCpf: "12345678909",
  createdAt: NOW,
  confirmExpiresAt: null,
  confirmedAt: null,
  cancelledAt: null,
  anonymizedAt: null,
  agenda: { name: "Doação de sangue", unitId: 1, serviceId: 2, timezone: "America/Sao_Paulo" },
  ...overrides,
});
const auditRows = () => prismaMock.captacaoAuditLog.createMany.mock.calls.flatMap((c: any) => c[0].data);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  guard.level = "gestao";
  prismaMock = createPrismaMock();
  process.env.CAPTACAO_PEPPER = PEPPER;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  prismaMock.captacaoAgendamento.groupBy.mockResolvedValue([]);
  prismaMock.captacaoAgendamento.findMany.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("GET /agendamentos/calendario/resumo", () => {
  it("agrupa por dia/status, omite dias vazios, mostra pendente vencido como EXPIRADO e ordena por data", async () => {
    prismaMock.captacaoAgendamento.groupBy
      .mockResolvedValueOnce([
        g("2026-11-04", "AGENDADO", 2),
        g("2026-11-03", "AGENDADO", 3),
        g("2026-11-03", "FALTOU", 1),
        g("2026-11-03", "PENDENTE_CONFIRMACAO", 2),
        g("2026-11-05", "PENDENTE_CONFIRMACAO", 1), // todo vencido: dia fica só com EXPIRADO
        g("2026-11-06", "CANCELADO", 4),
      ])
      .mockResolvedValueOnce([
        { slotDate: day("2026-11-03"), _count: { _all: 1 } },
        { slotDate: day("2026-11-05"), _count: { _all: 1 } },
      ]);
    const res = await call("/agendamentos/calendario/resumo?from=2026-11-01&to=2026-11-30&unitId=1&serviceId=2");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      from: "2026-11-01",
      to: "2026-11-30",
      days: [
        { date: "2026-11-03", total: 6, counts: { AGENDADO: 3, FALTOU: 1, PENDENTE_CONFIRMACAO: 1, EXPIRADO: 1 } },
        { date: "2026-11-04", total: 2, counts: { AGENDADO: 2 } },
        { date: "2026-11-05", total: 1, counts: { EXPIRADO: 1 } },
        { date: "2026-11-06", total: 4, counts: { CANCELADO: 4 } },
      ],
    });
    const args = prismaMock.captacaoAgendamento.groupBy.mock.calls[0][0];
    expect(args.by).toEqual(["slotDate", "status"]);
    expect(args.where).toEqual({
      slotDate: { gte: day("2026-11-01"), lte: day("2026-11-30") },
      agenda: { unitId: 1, serviceId: 2 },
    });
    expect(prismaMock.captacaoAgendamento.groupBy.mock.calls[1][0].where).toMatchObject({
      status: "PENDENTE_CONFIRMACAO",
      confirmExpiresAt: { lte: NOW },
    });
  });

  it("sem agendamentos: days vazio", async () => {
    const res = await call("/agendamentos/calendario/resumo?from=2026-11-01&to=2026-11-07");
    expect(await res.json()).toEqual({ from: "2026-11-01", to: "2026-11-07", days: [] });
  });

  it("intervalo de 42 dias passa; de 43 => 400", async () => {
    expect((await call("/agendamentos/calendario/resumo?from=2026-11-01&to=2026-12-12")).status).toBe(200);
    expect((await call("/agendamentos/calendario/resumo?from=2026-11-01&to=2026-12-13")).status).toBe(400);
  });

  it("from > to, data inválida, ausente e parâmetro extra => 400, sem tocar no banco", async () => {
    for (const q of [
      "from=2026-11-10&to=2026-11-01",
      "from=2026-02-31&to=2026-03-01",
      "from=2026-11-01",
      "to=2026-11-01",
      "from=2026-11-01&to=2026-11-07&foo=1",
      "from=2026-11-01&to=2026-11-07&status=AGENDADO",
      "from=2026-11-01&to=2026-11-07&q=maria",
    ]) {
      expect((await call(`/agendamentos/calendario/resumo?${q}`)).status, q).toBe(400);
    }
    expect(prismaMock.captacaoAgendamento.groupBy).not.toHaveBeenCalled();
  });

  it("auditoria LIST_APPOINTMENTS só com ids, sem PII", async () => {
    await call("/agendamentos/calendario/resumo?from=2026-11-01&to=2026-11-07");
    const rows = auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: "LIST_APPOINTMENTS", userId: 42 });
    expect(JSON.stringify(rows)).not.toMatch(/maria|@|2026-11-01/i);
  });

  it("atendimento no service => 403 mesmo que o guard deixasse passar", async () => {
    guard.level = "atendimento";
    expect((await call("/agendamentos/calendario/resumo?from=2026-11-01&to=2026-11-07")).status).toBe(403);
    expect(prismaMock.captacaoAgendamento.groupBy).not.toHaveBeenCalled();
  });
});

describe("GET /agendamentos/calendario/itens", () => {
  it("200: mesmo shape do item do dia, sem e-mail/telefone, ordenado por slotStart,id", async () => {
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([row(), row({ id: 6, agendaId: 3 })]);
    const res = await call("/agendamentos/calendario/itens?from=2026-11-03&to=2026-11-05&unitId=1&status=AGENDADO");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ from: "2026-11-03", to: "2026-11-05", truncated: false });
    expect(body.items).toHaveLength(2);
    expect(body.items[0]).toMatchObject({
      id: 5,
      agendaName: "Doação de sangue",
      unitId: 1,
      serviceId: 2,
      donorCpf: "***.456.789-**",
      slotDate: "2026-11-03",
    });
    expect(body.items[0]).not.toHaveProperty("donorEmail");
    expect(body.items[0]).not.toHaveProperty("donorPhone");
    const json = JSON.stringify(body);
    expect(json).not.toContain("maria@example.com");
    expect(json).not.toContain("11999998888");
    const args = prismaMock.captacaoAgendamento.findMany.mock.calls[0][0];
    expect(args.orderBy).toEqual([{ slotStart: "asc" }, { id: "asc" }]);
    expect(args.take).toBe(1001);
    expect(args.select.donorEmail).toBeUndefined();
    expect(args.select.donorPhone).toBeUndefined();
    expect(args.where).toEqual({
      slotDate: { gte: day("2026-11-03"), lte: day("2026-11-05") },
      status: "AGENDADO",
      agenda: { unitId: 1 },
    });
  });

  it("mais de 1000 linhas: devolve 1000 e truncated=true", async () => {
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue(Array.from({ length: 1001 }, (_, i) => row({ id: i + 1 })));
    const body = await (await call("/agendamentos/calendario/itens?from=2026-11-03&to=2026-11-03")).json();
    expect(body.items).toHaveLength(1000);
    expect(body.truncated).toBe(true);
    expect(body.items[999].id).toBe(1000);
  });

  it("exatamente 1000 linhas: truncated=false", async () => {
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue(Array.from({ length: 1000 }, (_, i) => row({ id: i + 1 })));
    const body = await (await call("/agendamentos/calendario/itens?from=2026-11-03&to=2026-11-03")).json();
    expect(body.items).toHaveLength(1000);
    expect(body.truncated).toBe(false);
  });

  it("intervalo de 8 dias passa; de 9 => 400", async () => {
    expect((await call("/agendamentos/calendario/itens?from=2026-11-01&to=2026-11-08")).status).toBe(200);
    expect((await call("/agendamentos/calendario/itens?from=2026-11-01&to=2026-11-09")).status).toBe(400);
  });

  it("status inválido, from>to, ausente e parâmetro extra => 400", async () => {
    for (const q of [
      "from=2026-11-01&to=2026-11-02&status=XYZ",
      "from=2026-11-05&to=2026-11-02",
      "to=2026-11-02",
      "from=2026-11-01&to=2026-11-02&page=1",
      "from=2026-11-01&to=2026-11-02&q=maria",
    ]) {
      expect((await call(`/agendamentos/calendario/itens?${q}`)).status, q).toBe(400);
    }
    expect(prismaMock.captacaoAgendamento.findMany).not.toHaveBeenCalled();
  });

  it("auditoria só com ids de agenda, sem PII", async () => {
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([row(), row({ id: 6, agendaId: 3 })]);
    await call("/agendamentos/calendario/itens?from=2026-11-03&to=2026-11-03");
    const rows = auditRows();
    expect(rows.map((r: any) => r.agendaId).sort()).toEqual([1, 3]);
    expect(rows.every((r: any) => r.action === "LIST_APPOINTMENTS")).toBe(true);
    expect(JSON.stringify(rows)).not.toMatch(/maria|@|silva|12345678909/i);
  });

  it("não conflita com /agendamentos/:id (não vira detalhe)", async () => {
    await call("/agendamentos/calendario/itens?from=2026-11-03&to=2026-11-03");
    expect(prismaMock.captacaoAgendamento.findUnique).not.toHaveBeenCalled();
  });
});
