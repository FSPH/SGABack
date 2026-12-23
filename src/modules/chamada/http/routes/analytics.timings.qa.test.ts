import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";

// Complementa analytics.rbac.test.ts: evita asserts vacuamente verdadeiros e cobre erros de auth/diretório nas rotas novas.
const prismaMock: any = {
  $queryRaw: vi.fn(),
  $executeRaw: vi.fn(),
  $transaction: vi.fn(),
  systemSetting: { findMany: vi.fn(), upsert: vi.fn() },
  service: { findMany: vi.fn() },
  unit: { findMany: vi.fn() },
  room: { findMany: vi.fn() },
};
import "../../../../test/registerChamadaPermissions.ts";
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));

const analytics = (await import("./analytics.ts")).default;
const { clearAdminCache } = await import("../../../../platform/auth/providers/barramentoPermissions.ts");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const TOKEN = `h.${Buffer.from(JSON.stringify({ groups_ids: [3] })).toString("base64url")}.s`;

function stubBarramento(links: unknown[], validStatus = 200) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (String(url).includes("/auth/validar")) return validStatus === 200 ? json({ user: { id: 7, groups_ids: [3] } }) : json({ error: "x" }, validStatus);
    if (String(url).includes("/permissionsLinksGroups/byGroup/")) return json(links);
    return json({});
  }));
}
const call = (path: string, token: string | null = TOKEN) => {
  const app = new Hono();
  app.route("/api/analytics", analytics);
  return app.request(`/api/analytics${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
};

const T0 = new Date("2026-10-19T13:00:00Z");
const ev = (id: number, ticketId: number, eventType: string, min: number, over: Record<string, unknown> = {}) => ({
  id, ticketId, workflowId: null, ticketCreatedAt: T0, eventType, occurredAt: new Date(T0.getTime() + min * 60_000),
  operatorId: null, step: 1, ...over,
});
const q = "from=2026-10-19&to=2026-10-19";
const ticketSqls = () => prismaMock.$queryRaw.mock.calls.map((c: any) => c[0]).filter((x: any) => String(x?.sql).includes("FROM tickets t"));

beforeEach(() => {
  vi.clearAllMocks();
  clearAdminCache();
  process.env.URL_AUTH_BARRAMENTO = "http://barramento.local";
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  prismaMock.$transaction.mockImplementation(async (arg: any) => (Array.isArray(arg) ? Promise.all(arg) : arg(prismaMock)));
  prismaMock.$executeRaw.mockResolvedValue(0);
  prismaMock.systemSetting.findMany.mockResolvedValue([]);
  prismaMock.service.findMany.mockResolvedValue([{ id: 1, name: "Consulta", slaMinutes: 10 }]);
  prismaMock.unit.findMany.mockResolvedValue([{ id: 1 }]);
  prismaMock.room.findMany.mockResolvedValue([]);
  prismaMock.$queryRaw.mockResolvedValue([]);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("rotas /sla/steps e /sla/operators: autenticação/autorização", () => {
  it.each(["/sla/steps", "/sla/operators"])("%s: token rejeitado pelo barramento => 401, sem consultar o banco", async (p) => {
    stubBarramento([{ id_application: 9, path: "/admin" }], 401);
    const res = await call(`${p}?${q}`);
    expect(res.status).toBe(401);
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
  });

  it.each(["/sla/steps", "/sla/operators"])("%s: sem token => 401; operador comum => 403; admin => 200", async (p) => {
    stubBarramento([{ id_application: 9, path: "/operator" }]);
    expect((await call(`${p}?${q}`, null)).status).toBe(401);
    expect((await call(`${p}?${q}`)).status).toBe(403);
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
    clearAdminCache();
    stubBarramento([{ id_application: 9, path: "/admin" }]);
    expect((await call(`${p}?${q}`)).status).toBe(200);
  });

  it("403 não vaza dados nem nomes de operadores", async () => {
    stubBarramento([{ id_application: 9, path: "/operator" }]);
    const res = await call(`/sla/operators?${q}`);
    expect(JSON.stringify(await res.json())).not.toMatch(/operators|Operador|response/);
  });
});

describe("filtro operatorId: controle positivo (o detector funciona) e ignorado no ranking", () => {
  beforeEach(() => stubBarramento([{ id_application: 9, path: "/admin" }]));

  it("CONTROLE: /sla (coorte) APLICA operatorId=9 no SQL", async () => {
    await call(`/sla?${q}&operatorId=9`);
    const sqls = ticketSqls();
    expect(sqls.length).toBeGreaterThan(0);
    expect(sqls.some((x: any) => x.values?.includes(9))).toBe(true);
  });

  it.each(["/sla/steps", "/sla/operators"])("%s: SQL de eventos existe e NÃO contém operatorId=9", async (p) => {
    await call(`${p}?${q}&operatorId=9`);
    const sqls = ticketSqls().filter((x: any) => String(x.sql).includes("ticket_events"));
    expect(sqls.length).toBeGreaterThan(0);
    expect(sqls.some((x: any) => x.values?.includes(9))).toBe(false);
  });
});

describe("/sla/operators: diretório e ranking ponta a ponta", () => {
  beforeEach(() => stubBarramento([{ id_application: 9, path: "/admin" }]));
  const t = (id: number, op: number, dur: number) => [
    ev(id * 10, id, "created", 0), ev(id * 10 + 1, id, "called", 0, { operatorId: op }),
    ev(id * 10 + 2, id, "started", 1, { operatorId: op }), ev(id * 10 + 3, id, "finished", 1 + dur, { operatorId: op }),
  ];

  it("tabela operator_directory ausente (42P01) só nesse SELECT: 200 com 'Operador #id' e ranking preservado", async () => {
    prismaMock.$queryRaw.mockImplementation(async (sql: any) => {
      if (String(sql?.sql).includes("operator_directory")) throw Object.assign(new Error('relation "operator_directory" does not exist'), { code: "P2010", meta: { code: "42P01" } });
      return [...t(1, 7, 5), ...t(2, 8, 25)];
    });
    const res = await call(`/sla/operators?${q}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.meta.source).toBe("events");
    expect(body.operators.map((o: any) => [o.operatorId, o.name, o.service.avg])).toEqual([[8, "Operador #8", 25], [7, "Operador #7", 5]]);
  });

  it("erro inesperado no diretório sobe como 5xx (não é mascarado)", async () => {
    prismaMock.$queryRaw.mockImplementation(async (sql: any) => {
      if (String(sql?.sql).includes("operator_directory")) throw new Error("connection reset");
      return t(1, 7, 5);
    });
    expect((await call(`/sla/operators?${q}`)).status).toBeGreaterThanOrEqual(500);
  });

  it("enriquece cada operador com chamadas, ausentes, cancelados, pausas e atendimentos por serviço e sala", async () => {
    prismaMock.service.findMany.mockResolvedValue([{ id: 1, name: "Consulta" }]);
    prismaMock.room.findMany.mockResolvedValue([{ id: 30, name: "Triagem 2" }]);
    const base = (id: number) => [ev(id * 10, id, "created", 0, { serviceId: 1 })];
    prismaMock.$queryRaw.mockResolvedValue([
      ...base(1),
      ev(11, 1, "called", 0, { operatorId: 7, serviceId: 1, roomId: 30 }), ev(12, 1, "started", 1, { operatorId: 7, serviceId: 1, roomId: 30 }),
      ev(13, 1, "paused", 3, { operatorId: 7 }), ev(14, 1, "resumed", 8, { operatorId: 7 }), ev(15, 1, "finished", 11, { operatorId: 7 }),
      ...base(2),
      ev(21, 2, "called", 0, { operatorId: 7, serviceId: 1, roomId: 30 }), ev(22, 2, "absent", 1, { operatorId: 7 }),
    ]);
    const body = await (await call(`/sla/operators?${q}`)).json();
    const op = body.operators.find((o: any) => o.operatorId === 7);
    expect(op).toMatchObject({ calls: 2, absent: 1, cancelled: 0, pauses: 1, pausedMinutes: 5 });
    expect(op.byService).toEqual([{ id: 1, name: "Consulta", count: 1 }]);
    expect(op.byRoom).toEqual([{ id: 30, name: "Triagem 2", count: 1 }]);
  });

  it("byService/byRoom somam o total do operador; sala não registrada e sala removida têm rótulos distintos", async () => {
    prismaMock.service.findMany.mockResolvedValue([{ id: 1, name: "Consulta" }]);
    prismaMock.room.findMany.mockResolvedValue([{ id: 30, name: "Triagem 2" }]);
    const done = (tk: number, roomId: number | null) => [
      ev(tk * 10, tk, "created", 0, { serviceId: 1 }),
      ev(tk * 10 + 1, tk, "called", 0, { operatorId: 7, serviceId: 1, roomId }),
      ev(tk * 10 + 2, tk, "started", 1, { operatorId: 7, serviceId: 1, roomId }),
      ev(tk * 10 + 3, tk, "finished", 6, { operatorId: 7, serviceId: 1, roomId }),
    ];
    prismaMock.$queryRaw.mockResolvedValue([
      ...done(1, 30), ...done(2, 30), ...done(3, null), ...done(4, 99),
      // iniciado e nunca encerrado: incompleto, não pode inflar o detalhe
      ev(50, 5, "created", 0, { serviceId: 1 }), ev(51, 5, "called", 0, { operatorId: 7, serviceId: 1, roomId: 30 }),
      ev(52, 5, "started", 1, { operatorId: 7, serviceId: 1, roomId: 30 }),
    ]);
    const body = await (await call(`/sla/operators?${q}`)).json();
    const op = body.operators.find((o: any) => o.operatorId === 7);
    const sum = (xs: Array<{ count: number }>) => xs.reduce((s, x) => s + x.count, 0);
    expect(op.service.count).toBe(4);
    expect(sum(op.byService)).toBe(op.service.count);
    expect(sum(op.byRoom)).toBe(op.service.count);
    expect(op.byRoom).toEqual([
      { id: 30, name: "Triagem 2", count: 2 },
      { id: 0, name: "Sala não registrada", count: 1 },
      { id: 99, name: "Sala #99", count: 1 },
    ]);
    // A sentinela 0 não é consultada no catálogo de salas.
    const roomIds = prismaMock.room.findMany.mock.calls.flatMap((c: any) => c[0]?.where?.id?.in ?? []);
    expect(roomIds).not.toContain(0);
  });

  it("ticket com atendimento aberto vira incompleteTickets e não entra no ranking", async () => {
    prismaMock.$queryRaw.mockResolvedValue([
      ...t(1, 7, 5),
      ev(50, 5, "created", 0), ev(51, 5, "called", 0, { operatorId: 8 }), ev(52, 5, "started", 1, { operatorId: 8 }),
    ]);
    const body = await (await call(`/sla/operators?${q}`)).json();
    expect(body.incompleteTickets).toBe(1);
    expect(body.operators.map((o: any) => o.operatorId)).toEqual([7]);
  });
});

describe("/sla/steps: dados incompletos e PII", () => {
  beforeEach(() => stubBarramento([{ id_application: 9, path: "/admin" }]));

  it("ticket cancelado antes da chamada: incompleto, sem amostras, 200", async () => {
    prismaMock.$queryRaw.mockResolvedValue([ev(1, 1, "created", 0), ev(2, 1, "cancelled", 3)]);
    const body = await (await call(`/sla/steps?${q}`)).json();
    expect(body.steps).toEqual([]);
    expect(body.incompleteTickets).toBe(1);
  });

  it("resposta de steps/operators nunca carrega customerName", async () => {
    prismaMock.$queryRaw.mockResolvedValue([
      { ...ev(1, 1, "created", 0), customerName: "Maria Secreta" }, { ...ev(2, 1, "called", 4), customerName: "Maria Secreta" },
    ]);
    for (const p of ["/sla/steps", "/sla/operators"]) {
      const text = await (await call(`${p}?${q}`)).text();
      expect(text, p).not.toMatch(/Maria Secreta|customerName/);
    }
  });
});
