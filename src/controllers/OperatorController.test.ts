import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

const roomModelMock = {
  claim: vi.fn(),
  findById: vi.fn(),
  listOccupants: vi.fn(),
  formatWithOccupants: vi.fn(),
  touch: vi.fn(),
  isOccupant: vi.fn(),
};
const broadcastUpdate = vi.fn();

vi.mock("../models/Room.ts", () => ({ RoomModel: roomModelMock }));
vi.mock("../lib/websocket.ts", () => ({ broadcastUpdate }));
vi.mock("../lib/prisma.ts", () => ({ db: () => ({}) }));
// A rota real aplica authMiddleware (chama o barramento externo); substituímos
// por um passthrough para testar só o comportamento do controller/rotas.
vi.mock("../utils/authMiddleware.ts", () => ({
  default: async (_c: any, next: any) => next(),
}));

const operatorRoutes = (await import("../routes/operator.ts")).default;

function buildApp() {
  const app = new Hono();
  app.route("/api/operator", operatorRoutes);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("POST /api/operator/rooms/:id/claim", () => {
  it("401 quando nenhum operador é identificado", async () => {
    const app = buildApp();
    const res = await app.request("/api/operator/rooms/1/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(401);
    expect(roomModelMock.claim).not.toHaveBeenCalled();
  });

  it("404 quando a sala não existe", async () => {
    roomModelMock.claim.mockResolvedValue({ status: "not_found" });
    const app = buildApp();
    const res = await app.request("/api/operator/rooms/999/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: 5 }),
    });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toMatch(/não encontrada/i);
    expect(broadcastUpdate).not.toHaveBeenCalled();
  });

  it("409 quando a sala está cheia", async () => {
    roomModelMock.claim.mockResolvedValue({ status: "full" });
    const app = buildApp();
    const res = await app.request("/api/operator/rooms/1/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: 5 }),
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toMatch(/máximo de operadores/i);
    expect(broadcastUpdate).not.toHaveBeenCalled();
  });

  it("200 com success e broadcast room_claimed + rooms_updated quando ok", async () => {
    const room = { id: 1, maxOperators: 1 };
    roomModelMock.claim.mockResolvedValue({ status: "ok", room });
    roomModelMock.listOccupants.mockResolvedValue([{ operator_id: 5, active: true }]);
    roomModelMock.formatWithOccupants.mockResolvedValue({ id: 1, occupants_active: 1 });

    const app = buildApp();
    const res = await app.request("/api/operator/rooms/1/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: 5, operator_name: "Ana" }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.room).toEqual({ id: 1, occupants_active: 1 });

    expect(roomModelMock.claim).toHaveBeenCalledWith(1, 5, "Ana");
    expect(broadcastUpdate).toHaveBeenCalledWith(
      null,
      expect.objectContaining({ type: "room_claimed", room_id: 1, operator_id: 5 })
    );
    expect(broadcastUpdate).toHaveBeenCalledWith(null, { type: "rooms_updated" });
  });
});

describe("POST /api/operator/rooms/:id/heartbeat", () => {
  it("401 quando nenhum operador é identificado", async () => {
    const app = buildApp();
    const res = await app.request("/api/operator/rooms/1/heartbeat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(401);
    expect(roomModelMock.touch).not.toHaveBeenCalled();
  });

  it("200 com success e occupant=true quando o touch atualiza a ocupação", async () => {
    roomModelMock.touch.mockResolvedValue(true);
    const app = buildApp();
    const res = await app.request("/api/operator/rooms/1/heartbeat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: 7 }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ success: true, occupant: true });
    expect(roomModelMock.touch).toHaveBeenCalledWith(1, 7);
  });

  it("occupant=false quando o operador não é (mais) ocupante", async () => {
    roomModelMock.touch.mockResolvedValue(false);
    const app = buildApp();
    const res = await app.request("/api/operator/rooms/1/heartbeat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: 7 }),
    });
    const body = await res.json();
    expect(body).toEqual({ success: true, occupant: false });
  });
});

describe("POST /api/operator/call-next — erros de claim", () => {
  it("409 quando a sala já está cheia", async () => {
    roomModelMock.findById.mockResolvedValue({ id: 1, maxCapacity: 1 });
    roomModelMock.claim.mockResolvedValue({ status: "full" });

    const app = buildApp();
    const res = await app.request("/api/operator/call-next", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ room_id: 1, user_id: 5 }),
    });

    expect(res.status).toBe(409);
  });

  it("404 quando a sala não existe (findById retorna null)", async () => {
    roomModelMock.findById.mockResolvedValue(null);

    const app = buildApp();
    const res = await app.request("/api/operator/call-next", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ room_id: 999, user_id: 5 }),
    });

    expect(res.status).toBe(404);
    expect(roomModelMock.claim).not.toHaveBeenCalled();
  });
});

describe("POST /api/operator/tickets/:id/call — erros de claim", () => {
  it("409 quando a sala já está cheia", async () => {
    roomModelMock.findById.mockResolvedValue({ id: 1, maxCapacity: 1 });
    roomModelMock.claim.mockResolvedValue({ status: "full" });

    const app = buildApp();
    const res = await app.request("/api/operator/tickets/42/call", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ room_id: 1, user_id: 5 }),
    });

    expect(res.status).toBe(409);
  });

  it("404 quando a sala não existe (findById retorna null)", async () => {
    roomModelMock.findById.mockResolvedValue(null);

    const app = buildApp();
    const res = await app.request("/api/operator/tickets/42/call", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ room_id: 999, user_id: 5 }),
    });

    expect(res.status).toBe(404);
    expect(roomModelMock.claim).not.toHaveBeenCalled();
  });
});
