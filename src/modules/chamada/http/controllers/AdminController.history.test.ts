import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { createPrismaMock } from "../../../../test/prismaMock.ts";

const prismaMock = createPrismaMock();
const ticketModelMock = { findById: vi.fn(), markOldAsLost: vi.fn() };

vi.mock("../../infra/Ticket.ts", () => ({ TicketModel: ticketModelMock }));
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));
vi.mock("../../infra/realtime/websocket.ts", () => ({ broadcastUpdate: vi.fn(), isOperatorConnected: vi.fn() }));
vi.mock("../../../../platform/auth/authMiddleware.ts", async () => ({
  default: (await import("../../../../test/fakeAuth.ts")).barramentoLinksAuthMiddleware,
}));

const admin = (await import("../routes/admin.ts")).default;
const { clearAdminCache } = await import("../../../../platform/auth/providers/barramentoPermissions.ts");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const asRole = (path: string) => {
  clearAdminCache();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json([{ id_application: 9, path }])));
};

const get = (path: string) => {
  const app = new Hono();
  app.route("/api/admin", admin);
  return app.request(`/api/admin${path}`);
};

const T0 = new Date("2026-10-19T13:00:00Z").getTime();
const at = (min: number) => new Date(T0 + min * 60_000);
const row = (id: number, ticketId: number, eventType: string, min: number, over: Record<string, unknown> = {}) => ({
  id: BigInt(id), ticketId, eventType, occurredAt: at(min), roomId: null, operatorId: null,
  fromStatus: null, toStatus: null, step: 1, reason: null, ...over,
});

const ticketRow = (id: number, over: Record<string, unknown> = {}) => ({
  id, ticketNumber: `A00${id}`, status: "finished", serviceId: 1, unitId: 1, roomId: 3, operatorId: 7, workflowId: null,
  currentStep: 1, workflowCompleted: true, isPriority: false, priorityType: null, customerName: "Fulano", notes: "obs",
  createdAt: at(0), updatedAt: at(20), calledAt: at(5), startedAt: at(6), pausedAt: null, finishedAt: at(16),
  service: { name: "S", color: "#fff" }, unit: { name: "U" }, room: { name: "Guiche 1", roomType: "guiche" }, ...over,
});

beforeEach(() => {
  vi.resetAllMocks();
  process.env.URL_AUTH_BARRAMENTO = "http://barramento.local";
  vi.spyOn(console, "warn").mockImplementation(() => {});
  asRole("/admin");
  ticketModelMock.markOldAsLost.mockResolvedValue({ count: 0 });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GET /api/admin/tickets - summary", () => {
  beforeEach(() => {
    prismaMock.ticket.count.mockResolvedValue(2);
    prismaMock.ticket.findMany.mockResolvedValue([ticketRow(1), ticketRow(2)]);
  });

  it("anexa summary por senha com 1 query de eventos e 1 de nomes; senha sem eventos e legacy", async () => {
    prismaMock.ticketEvent.findMany.mockResolvedValue([
      row(1, 1, "created", 0),
      row(2, 1, "called", 5, { operatorId: 7 }),
      row(3, 1, "started", 6, { operatorId: 7 }),
      row(4, 1, "finished", 16, { operatorId: 8 }),
    ]);
    prismaMock.operatorDirectory.findMany.mockResolvedValue([{ operatorId: 7, name: "Ana" }]);

    const res = await get("/tickets");
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(prismaMock.ticketEvent.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.ticketEvent.findMany.mock.calls[0][0].where).toEqual({ ticketId: { in: [1, 2] } });
    expect(prismaMock.operatorDirectory.findMany).toHaveBeenCalledTimes(1);

    const [a, b] = body.tickets;
    expect(a.summary).toMatchObject({
      source: "events", started_by: { id: 7, name: "Ana" }, finished_by: { id: 8, name: "Operador #8" },
      total_wait_min: 5, total_service_min: 10, total_elapsed_min: 16, steps: 1,
    });
    expect(b.summary).toMatchObject({ source: "legacy", started_by: { id: 7, name: "Ana" }, total_wait_min: 5, total_service_min: 10 });
    // campos atuais inalterados
    expect(a).toMatchObject({ id: 1, ticket_number: "A001", customer_name: "Fulano", notes: "obs", room_name: "Guiche 1" });
    expect(body).toMatchObject({ total: 2, pages: 1 });
  });

  it("falha em eventos e diretorio degrada (legacy / fallback) e nunca vira 500", async () => {
    prismaMock.ticketEvent.findMany.mockRejectedValue(new Error("relation ticket_events does not exist"));
    prismaMock.operatorDirectory.findMany.mockRejectedValue(new Error("down"));
    const res = await get("/tickets");
    expect(res.status).toBe(200);
    const { tickets } = await res.json();
    expect(tickets[0].summary).toMatchObject({ source: "legacy", started_by: { id: 7, name: "Operador #7" } });
  });

  it("sem N+1: 40 senhas na pagina => numero constante de queries e summary para cada uma", async () => {
    const many = Array.from({ length: 40 }, (_, i) => ticketRow(i + 1, { operatorId: (i % 4) + 1 }));
    prismaMock.ticket.findMany.mockResolvedValue(many);
    prismaMock.ticket.count.mockResolvedValue(40);
    prismaMock.ticketEvent.findMany.mockResolvedValue(many.map((t) => row(t.id, t.id, "created", 0)));
    prismaMock.operatorDirectory.findMany.mockResolvedValue([]);

    const res = await get("/tickets?limit=40");
    const body = await res.json();

    expect(body.tickets).toHaveLength(40);
    expect(body.tickets.every((t: any) => t.summary !== null)).toBe(true);
    expect(ticketModelMock.markOldAsLost).toHaveBeenCalledTimes(1);
    expect(prismaMock.ticket.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.ticketEvent.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.operatorDirectory.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.workflowStep.findMany).not.toHaveBeenCalled();
    expect(prismaMock.room.findMany).not.toHaveBeenCalled();
  });

  it("search e limitado a 50 caracteres", async () => {
    prismaMock.ticketEvent.findMany.mockResolvedValue([]);
    expect((await get(`/tickets?search=${"a".repeat(200)}`)).status).toBe(200);
    const where = prismaMock.ticket.findMany.mock.calls[0][0].where;
    expect(where.OR[0].ticketNumber.contains).toBe("a".repeat(50));
  });

  it("unitId invalido (0, vazio, texto, decimal, negativo) => 400 sem consultar; valido filtra", async () => {
    for (const v of ["0", "", "abc", "1.5", "-2"]) {
      expect((await get(`/tickets?unitId=${v}`)).status, v).toBe(400);
    }
    expect(prismaMock.ticket.findMany).not.toHaveBeenCalled();
    prismaMock.ticketEvent.findMany.mockResolvedValue([]);
    expect((await get("/tickets?unitId=3")).status).toBe(200);
    expect(prismaMock.ticket.findMany.mock.calls[0][0].where.unitId).toBe(3);
  });

  it("serviceId invalido => 400 sem consultar; valido filtra por servico", async () => {
    for (const v of ["0", "", "abc", "1.5", "-2"]) {
      expect((await get(`/tickets?serviceId=${v}`)).status, v).toBe(400);
    }
    expect(prismaMock.ticket.findMany).not.toHaveBeenCalled();
    prismaMock.ticketEvent.findMany.mockResolvedValue([]);
    expect((await get("/tickets?serviceId=4")).status).toBe(200);
    expect(prismaMock.ticket.findMany.mock.calls[0][0].where.serviceId).toBe(4);
  });

  it("a busca tambem procura pelo nome do usuario (sem diferenciar caixa)", async () => {
    prismaMock.ticketEvent.findMany.mockResolvedValue([]);
    await get("/tickets?search=maria");
    const where = prismaMock.ticket.findMany.mock.calls[0][0].where;
    expect(where.OR).toContainEqual({ customerName: { contains: "maria", mode: "insensitive" } });
  });

  it("page*limit limitado a 10000: page acima do teto e reduzida a ultima pagina alcancavel", async () => {
    prismaMock.ticketEvent.findMany.mockResolvedValue([]);
    expect((await get("/tickets?page=99999&limit=20")).status).toBe(200);
    expect(prismaMock.ticket.findMany.mock.calls[0][0]).toMatchObject({ skip: 499 * 20, take: 20 });
    await get("/tickets?page=99999&limit=100");
    expect(prismaMock.ticket.findMany.mock.calls[1][0]).toMatchObject({ skip: 99 * 100, take: 100 });
    await get("/tickets?page=5&limit=20");
    expect(prismaMock.ticket.findMany.mock.calls[2][0]).toMatchObject({ skip: 80 });
  });

  it("nao admin recebe 403 e nenhuma consulta de eventos", async () => {
    asRole("/operador");
    expect((await get("/tickets")).status).toBe(403);
    expect(prismaMock.ticketEvent.findMany).not.toHaveBeenCalled();
  });

  it("pagina vazia nao consulta eventos", async () => {
    prismaMock.ticket.findMany.mockResolvedValue([]);
    prismaMock.ticket.count.mockResolvedValue(0);
    expect((await get("/tickets")).status).toBe(200);
    expect(prismaMock.ticketEvent.findMany).not.toHaveBeenCalled();
  });
});

describe("GET /api/admin/tickets/:id/timeline", () => {
  it("400 para id invalido", async () => {
    for (const id of ["abc", "0", "-1", "1.5"]) {
      expect((await get(`/tickets/${id}/timeline`)).status, id).toBe(400);
    }
    expect(prismaMock.ticket.findUnique).not.toHaveBeenCalled();
  });

  it("404 para senha inexistente", async () => {
    prismaMock.ticket.findUnique.mockResolvedValue(null);
    const res = await get("/tickets/99/timeline");
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe("TICKET_NOT_FOUND");
  });

  it("403 para quem nao e admin", async () => {
    asRole("/operador");
    expect((await get("/tickets/1/timeline")).status).toBe(403);
  });

  it("200 com resumo, etapas (nome do fluxo e da sala) e eventos; sem customer_name/notes", async () => {
    prismaMock.ticket.findUnique.mockResolvedValue({
      id: 5, createdAt: at(0), calledAt: at(20), startedAt: at(21), finishedAt: at(31), operatorId: 3, workflowId: 10,
    });
    prismaMock.ticketEvent.findMany.mockResolvedValue([
      row(30, 5, "finished", 31, { step: 2, operatorId: 3, roomId: 4 }),
      row(10, 5, "created", 0, { step: 1 }),
      row(11, 5, "called", 2, { step: 1, operatorId: 1, roomId: 3 }),
      row(12, 5, "started", 3, { step: 1, operatorId: 1, roomId: 3 }),
      row(13, 5, "forwarded", 8, { step: 1, operatorId: 1, roomId: 3 }),
      row(20, 5, "called", 20, { step: 2, operatorId: 2, roomId: 4 }),
      row(21, 5, "started", 21, { step: 2, operatorId: 2, roomId: 4 }),
    ]);
    prismaMock.operatorDirectory.findMany.mockResolvedValue([{ operatorId: 1, name: "Ana" }]);
    prismaMock.workflowStep.findMany.mockResolvedValue([{ stepOrder: 1, name: "Triagem" }, { stepOrder: 2, name: null }]);
    prismaMock.room.findMany.mockResolvedValue([{ id: 3, name: "Guiche 1" }, { id: 4, name: "Sala 2" }]);

    const res = await get("/tickets/5/timeline");
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.ticket_id).toBe(5);
    expect(body.summary).toMatchObject({ source: "events", transfers: 1, steps: 2, started_by: { id: 1, name: "Ana" }, finished_by: { id: 3, name: "Operador #3" }, incomplete: false });
    expect(body.steps.map((s: any) => [s.step_name, s.room_name, s.wait_min])).toEqual([["Triagem", "Guiche 1", 2], ["Etapa 2", "Sala 2", 12]]);
    expect(body.events.map((e: any) => e.id)).toEqual([10, 11, 12, 13, 20, 21, 30]);
    expect(typeof body.events[0].id).toBe("number");
    expect(body.events[1]).toMatchObject({ step_name: "Triagem", room_name: "Guiche 1", operator: { id: 1, name: "Ana" } });
    expect(JSON.stringify(body)).not.toMatch(/customer_name|notes/);
    expect(prismaMock.ticket.findUnique.mock.calls[0][0].select).not.toHaveProperty("customerName");
  });

  it("etapa unica (sem fluxo): step_name = 'Etapa unica'; sem eventos => legacy", async () => {
    prismaMock.ticket.findUnique.mockResolvedValue({
      id: 6, createdAt: at(0), calledAt: at(4), startedAt: at(5), finishedAt: at(15), operatorId: null, workflowId: null,
    });
    prismaMock.ticketEvent.findMany.mockResolvedValue([row(1, 6, "created", 0)]);
    const res = await get("/tickets/6/timeline");
    const body = await res.json();
    expect(body.steps[0].step_name).toBe("Etapa única");
    expect(prismaMock.workflowStep.findMany).not.toHaveBeenCalled();

    prismaMock.ticketEvent.findMany.mockResolvedValue([]);
    const legacy = await (await get("/tickets/6/timeline")).json();
    expect(legacy.summary).toMatchObject({ source: "legacy", total_wait_min: 4, total_service_min: 10 });
    expect(legacy.steps).toEqual([]);
    expect(legacy.events).toEqual([]);
  });

  it("falha ao ler ticket_events: 200 legacy (nao 500); senha inexistente segue 404", async () => {
    prismaMock.ticket.findUnique.mockResolvedValue({
      id: 8, status: "finished", createdAt: at(0), calledAt: at(4), startedAt: at(5), finishedAt: at(15), operatorId: 3, workflowId: null,
    });
    prismaMock.ticketEvent.findMany.mockRejectedValue(new Error("relation ticket_events does not exist"));
    prismaMock.operatorDirectory.findMany.mockResolvedValue([]);
    const res = await get("/tickets/8/timeline");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ticket_id: 8, events: [], steps: [], summary: { source: "legacy", finished_by: { id: 3 } } });

    prismaMock.ticket.findUnique.mockResolvedValue(null);
    expect((await get("/tickets/9/timeline")).status).toBe(404);
  });

  it("nomes de etapa/sala indisponiveis degradam para fallback", async () => {
    prismaMock.ticket.findUnique.mockResolvedValue({
      id: 7, createdAt: at(0), calledAt: null, startedAt: null, finishedAt: null, operatorId: null, workflowId: 10,
    });
    prismaMock.ticketEvent.findMany.mockResolvedValue([row(1, 7, "created", 0, { roomId: 3 })]);
    prismaMock.workflowStep.findMany.mockRejectedValue(new Error("down"));
    prismaMock.room.findMany.mockRejectedValue(new Error("down"));
    const body = await (await get("/tickets/7/timeline")).json();
    expect(body.steps[0].step_name).toBe("Etapa 1");
    expect(body.events[0].room_name).toBeNull();
  });
});

describe("GET /api/admin/tickets - período", () => {
  beforeEach(() => {
    prismaMock.ticket.count.mockResolvedValue(0);
    prismaMock.ticket.findMany.mockResolvedValue([]);
    prismaMock.ticketEvent.findMany.mockResolvedValue([]);
    prismaMock.operatorDirectory.findMany.mockResolvedValue([]);
  });

  it("from > to => 400 com mensagem clara, sem consultar as senhas", async () => {
    const res = await get("/tickets?from=2026-10-20T00:00:00Z&to=2026-10-19T00:00:00Z");
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/from.*posterior.*to/i);
    expect(prismaMock.ticket.findMany).not.toHaveBeenCalled();
  });

  it("from == to e from < to continuam aceitos", async () => {
    expect((await get("/tickets?from=2026-10-19T00:00:00Z&to=2026-10-19T00:00:00Z")).status).toBe(200);
    const res = await get("/tickets?from=2026-10-19T00:00:00Z&to=2026-10-20T00:00:00Z");
    expect(res.status).toBe(200);
    expect(prismaMock.ticket.findMany.mock.calls.at(-1)![0].where.createdAt).toEqual({
      gte: new Date("2026-10-19T00:00:00Z"), lte: new Date("2026-10-20T00:00:00Z"),
    });
  });
});

