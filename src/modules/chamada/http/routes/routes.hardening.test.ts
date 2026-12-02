import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";

const ticketModelMock = { findById: vi.fn(), markOldAsLost: vi.fn() };
const prismaMock: any = { ticket: { findMany: vi.fn(), count: vi.fn() } };
const ok = (c: any) => c.json({ ok: true });
const workflowController = {
  listWorkflows: ok,
  createWorkflow: ok,
  updateWorkflow: ok,
  deleteWorkflow: ok,
  toggleWorkflow: ok,
};
const dashboardController = { getSummary: ok, getPerformance: ok };

vi.mock("../../infra/Ticket.ts", () => ({ TicketModel: ticketModelMock }));
vi.mock("../../infra/Ticket", () => ({ TicketModel: ticketModelMock }));
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));
vi.mock("../../infra/realtime/websocket.ts", () => ({ broadcastUpdate: vi.fn(), isOperatorConnected: vi.fn() }));
vi.mock("../../infra/realtime/websocket", () => ({ broadcastUpdate: vi.fn(), isOperatorConnected: vi.fn() }));
vi.mock("../controllers/WorkflowController.ts", () => ({ WorkflowController: workflowController }));
vi.mock("../controllers/DashboardController.ts", () => ({ DashboardController: dashboardController }));
vi.mock("../../../../platform/auth/authMiddleware.ts", () => ({
  default: async (c: any, next: any) => {
    c.set("user", { id: 1 });
    c.set("authToken", `h.${Buffer.from(JSON.stringify({ groups_ids: [3] })).toString("base64url")}.s`);
    await next();
  },
}));

const workflows = (await import("./workflows.ts")).default;
const dashboard = (await import("./dashboard.ts")).default;
const admin = (await import("./admin.ts")).default;
const tickets = (await import("./tickets.ts")).default;
const { clearAdminCache } = await import("../../../../platform/auth/requireAdmin.ts");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const asRole = (path: string) => {
  clearAdminCache();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json([{ id_application: 9, path }])));
};

function app() {
  const a = new Hono();
  a.route("/api/workflows", workflows);
  a.route("/api/dashboard", dashboard);
  a.route("/api/admin", admin);
  a.route("/api/tickets", tickets);
  return a;
}

beforeEach(() => {
  vi.resetAllMocks();
  process.env.URL_AUTH_BARRAMENTO = "http://barramento.local";
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("workflows: mutações exigem administrador; leitura só autenticação", () => {
  it("operador (não admin): GET 200, POST/PUT/DELETE/toggle 403", async () => {
    asRole("/operador");
    const a = app();
    expect((await a.request("/api/workflows")).status).toBe(200);
    expect((await a.request("/api/workflows", { method: "POST" })).status).toBe(403);
    expect((await a.request("/api/workflows/1", { method: "PUT" })).status).toBe(403);
    expect((await a.request("/api/workflows/1", { method: "DELETE" })).status).toBe(403);
    expect((await a.request("/api/workflows/1/toggle", { method: "POST" })).status).toBe(403);
  });

  it("administrador: mutações 200", async () => {
    asRole("/admin");
    const a = app();
    expect((await a.request("/api/workflows", { method: "POST" })).status).toBe(200);
    expect((await a.request("/api/workflows/1/toggle", { method: "POST" })).status).toBe(200);
  });
});

describe("dashboard: somente administrador", () => {
  it("403 para operador e 200 para admin", async () => {
    asRole("/operador");
    expect((await app().request("/api/dashboard/summary")).status).toBe(403);
    asRole("/admin");
    expect((await app().request("/api/dashboard/summary")).status).toBe(200);
    expect((await app().request("/api/dashboard/performance")).status).toBe(200);
  });
});

describe("GET /api/admin/tickets — paginação e datas", () => {
  beforeEach(() => {
    asRole("/admin");
    prismaMock.ticket.findMany.mockResolvedValue([]);
    prismaMock.ticket.count.mockResolvedValue(0);
  });

  it("limita limit a 100 e page >= 1; valores inválidos caem no padrão", async () => {
    await app().request("/api/admin/tickets?limit=100000&page=-3");
    expect(prismaMock.ticket.findMany.mock.calls[0][0]).toMatchObject({ take: 100, skip: 0 });

    await app().request("/api/admin/tickets?limit=abc&page=2");
    expect(prismaMock.ticket.findMany.mock.calls[1][0]).toMatchObject({ take: 20, skip: 20 });
  });

  it("400 para datas inválidas e unitId inválido", async () => {
    expect((await app().request("/api/admin/tickets?from=nao-e-data")).status).toBe(400);
    expect((await app().request("/api/admin/tickets?to=2024-99-99")).status).toBe(400);
    expect((await app().request("/api/admin/tickets?unitId=abc")).status).toBe(400);
    expect(prismaMock.ticket.findMany).not.toHaveBeenCalled();
  });

  it("aceita datas válidas", async () => {
    const res = await app().request("/api/admin/tickets?from=2024-01-01&to=2024-01-31T23:59:59Z");
    expect(res.status).toBe(200);
    const where = prismaMock.ticket.findMany.mock.calls[0][0].where;
    expect(where.createdAt.gte).toBeInstanceOf(Date);
    expect(where.createdAt.lte).toBeInstanceOf(Date);
  });
});

describe("GET /api/tickets/:id (público) — sem campos internos", () => {
  it("retorna só campos da tela de acompanhamento (sem notes/operatorId/customerName)", async () => {
    ticketModelMock.findById.mockResolvedValue({
      id: 7,
      ticketNumber: "A007",
      status: "called",
      serviceId: 2,
      unitId: 1,
      roomId: 3,
      operatorId: 55,
      notes: "dado clínico",
      customerName: "Fulana",
      isPriority: true,
      priorityType: "idoso",
      createdAt: "2024-01-01T10:00:00.000Z",
      calledAt: null,
      service: { name: "Consulta", color: "#fff" },
      room: { name: "Guichê 1" },
      unit: { name: "Unidade" },
    });

    const res = await app().request("/api/tickets/7");
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      id: 7,
      ticketNumber: "A007",
      status: "called",
      service_name: "Consulta",
      color: "#fff",
      room_name: "Guichê 1",
      is_priority: 1,
      service_id: 2,
    });
    for (const internal of ["notes", "operatorId", "customerName", "unitId", "roomId", "service", "room", "unit"]) {
      expect(body).not.toHaveProperty(internal);
    }
  });

  it("404 quando não existe e 400 para id inválido", async () => {
    ticketModelMock.findById.mockResolvedValue(null);
    expect((await app().request("/api/tickets/9")).status).toBe(404);
    expect((await app().request("/api/tickets/abc")).status).toBe(400);
  });
});
