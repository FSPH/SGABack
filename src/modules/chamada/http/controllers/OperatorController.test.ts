import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

const roomModelMock = {
  claim: vi.fn(),
  findById: vi.fn(),
  listOccupants: vi.fn(),
  formatWithOccupants: vi.fn(),
  touch: vi.fn(),
  release: vi.fn(),
  isOccupant: vi.fn(),
  hasActiveTicket: vi.fn(),
};
const roomEvents = {
  claimed: vi.fn(),
  released: vi.fn(),
  roomsUpdated: vi.fn(),
};
const broadcastUpdate = vi.fn();
const directory = { remember: vi.fn(async (_id: number, _name?: string) => true) };
const recorder = { record: vi.fn(async (_input: any) => {}) };
const ticketModelMock = { findById: vi.fn(), updateStatusIf: vi.fn() };
const prismaMock: any = {
  ticket: { count: vi.fn(), findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findUnique: vi.fn() },
  serviceRoom: { findMany: vi.fn(async () => [{ serviceId: 5 }]) },
  $queryRawUnsafe: vi.fn(),
  priorityType: { findMany: vi.fn(async () => []) },
  roomCancelReason: { findFirst: vi.fn() },
  serviceCancelReason: { findFirst: vi.fn(), findMany: vi.fn() },
  workflowStepRoom: { findFirst: vi.fn() },
  roomOccupancy: { create: vi.fn() },
  ticketEvent: { findMany: vi.fn(async () => []) },
};

vi.mock("../../infra/Ticket.ts", () => ({ TicketModel: ticketModelMock }));
vi.mock("../../infra/Room.ts", () => ({ RoomModel: roomModelMock }));
vi.mock("../../infra/OperatorDirectory.ts", () => ({ OperatorDirectoryModel: directory }));
vi.mock("../../application/RoomEvents.ts", () => ({ RoomEvents: roomEvents }));
vi.mock("../../infra/realtime/websocket.ts", () => ({ broadcastUpdate }));
vi.mock("../../application/TicketEventRecorder.ts", () => ({ TicketEventRecorder: recorder }));
vi.mock("../../infra/Workflow.ts", () => ({ WorkflowModel: { getRoomSteps: vi.fn(async () => []) } }));
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));
vi.mock("../../application/SettingsService.ts", () => ({
  SettingsService: {
    getAll: vi.fn(async () => ({ idle_timeout_s: 600, idle_warning_s: 60, heartbeat_interval_s: 15 })),
  },
}));
// A rota real aplica authMiddleware (chama o barramento externo); substituímos por um
// passthrough que injeta o usuário a partir do header x-user (JSON).
vi.mock("../../../../platform/auth/authMiddleware.ts", () => ({
  default: async (c: any, next: any) => {
    const raw = c.req.header("x-user");
    if (raw) c.set("user", JSON.parse(raw));
    const token = c.req.header("x-token");
    if (token) c.set("authToken", token);
    await next();
  },
}));

// RBAC de aplicação (barramento) é coberto em requireAdmin.test.ts; aqui só o encaixe na rota.
const appAccess = vi.fn(async (_c: any, next: any) => next());
const isAdminUser = vi.fn();
vi.mock("../../../../platform/auth/requireAdmin.ts", () => ({
  requireAppAccess: (c: any, next: any) => appAccess(c, next),
  isAdminUser: (...args: any[]) => isAdminUser(...args),
  default: async (_c: any, next: any) => next(),
}));

const operatorRoutes = (await import("../routes/operator.ts")).default;
const { setTombstone, clearAllTombstones } = await import("../../application/OccupancyTombstones.ts");

function buildApp() {
  const app = new Hono();
  app.route("/api/operator", operatorRoutes);
  return app;
}

const post = (path: string, body: unknown, user: unknown = { id: 5 }) =>
  buildApp().request(`/api/operator${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(user ? { "x-user": JSON.stringify(user) } : {}) },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.resetAllMocks();
  appAccess.mockImplementation(async (_c: any, next: any) => next());
  ticketModelMock.updateStatusIf.mockResolvedValue(true);
  clearAllTombstones();
});

describe("RBAC de aplicação e validação de :id em /api/operator", () => {
  it("403 em qualquer rota quando o usuário não tem acesso à aplicação (requireAppAccess)", async () => {
    appAccess.mockImplementation(async (c: any) => c.json({ message: "Sem acesso a esta aplicação" }, 403));
    const res = await post("/rooms/1/claim", {});
    expect(res.status).toBe(403);
    expect(roomModelMock.claim).not.toHaveBeenCalled();
    expect((await get("/state?room_id=1")).status).toBe(403);
  });

  it("400 para :id não numérico em /rooms/:id/* e /tickets/:id/*", async () => {
    expect((await post("/rooms/abc/claim", {})).status).toBe(400);
    expect((await post("/rooms/abc/heartbeat", {})).status).toBe(400);
    expect((await post("/tickets/abc/start", {})).status).toBe(400);
    expect(roomModelMock.claim).not.toHaveBeenCalled();
  });
});

describe("POST /rooms/:id/claim", () => {
  it("401 quando nenhum operador é identificado (user_id do corpo é ignorado)", async () => {
    const res = await post("/rooms/1/claim", { user_id: 99 }, null);
    expect(res.status).toBe(401);
    expect(roomModelMock.claim).not.toHaveBeenCalled();
  });

  it("404 ROOM_NOT_FOUND", async () => {
    roomModelMock.claim.mockResolvedValue({ status: "not_found" });
    const res = await post("/rooms/999/claim", {});
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.code).toBe("ROOM_NOT_FOUND");
    expect(body.error).toMatch(/não encontrada/i);
    expect(roomEvents.claimed).not.toHaveBeenCalled();
  });

  it("409 ROOM_FULL", async () => {
    roomModelMock.claim.mockResolvedValue({ status: "full" });
    const res = await post("/rooms/1/claim", {});
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("ROOM_FULL");
    expect(body.error).toMatch(/máximo de operadores/i);
  });

  describe("sala lotada e administrador", () => {
    const postAs = (headers: Record<string, string>) =>
      buildApp().request("/api/operator/rooms/1/claim", {
        method: "POST",
        headers: { "content-type": "application/json", "x-user": JSON.stringify({ id: 5 }), ...headers },
        body: JSON.stringify({ is_admin: true }), // flag do corpo é ignorada
      });

    it("admin (barramento) entra como ocupante extra: reexecuta o claim com allowOverMax e loga o override", async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      roomModelMock.claim
        .mockResolvedValueOnce({ status: "full" })
        .mockResolvedValueOnce({ status: "ok", room: { id: 1 }, releasedRoomIds: [] });
      roomModelMock.formatWithOccupants.mockResolvedValue({ id: 1 });
      isAdminUser.mockResolvedValue({ admin: true });

      const res = await postAs({ "x-token": "tok" });

      expect(res.status).toBe(200);
      expect(roomModelMock.claim).toHaveBeenNthCalledWith(2, 1, 5, undefined, { allowOverMax: true });
      expect(isAdminUser).toHaveBeenCalledWith("tok", { id: 5 }, undefined);
      expect(log).toHaveBeenCalledWith("[claimRoom] admin override room=1 operatorId=5");
      expect(roomEvents.claimed).toHaveBeenCalledWith(1, 5);
      log.mockRestore();
    });

    it("não-admin continua com 409 ROOM_FULL (sem segundo claim)", async () => {
      roomModelMock.claim.mockResolvedValue({ status: "full" });
      isAdminUser.mockResolvedValue({ admin: false, reason: "x" });
      const res = await postAs({ "x-token": "tok" });
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("ROOM_FULL");
      expect(roomModelMock.claim).toHaveBeenCalledTimes(1);
    });

    it("barramento indisponível => fail-closed: 409 ROOM_FULL, sem 500", async () => {
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      roomModelMock.claim.mockResolvedValue({ status: "full" });
      isAdminUser.mockRejectedValue(new Error("barramento respondeu 503"));
      const res = await postAs({ "x-token": "tok" });
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("ROOM_FULL");
      expect(roomModelMock.claim).toHaveBeenCalledTimes(1);
      err.mockRestore();
    });

    it("sem token => não consulta o barramento e mantém ROOM_FULL", async () => {
      roomModelMock.claim.mockResolvedValue({ status: "full" });
      const res = await postAs({});
      expect(res.status).toBe(409);
      expect(isAdminUser).not.toHaveBeenCalled();
    });

    it("sala não cheia não consulta o barramento", async () => {
      roomModelMock.claim.mockResolvedValue({ status: "ok", room: { id: 1 }, releasedRoomIds: [] });
      roomModelMock.formatWithOccupants.mockResolvedValue({ id: 1 });
      expect((await postAs({ "x-token": "tok" })).status).toBe(200);
      expect(isAdminUser).not.toHaveBeenCalled();
    });

    it("admin em sala inativa ou com senha em outra sala: recusa do 2º claim é mantida", async () => {
      isAdminUser.mockResolvedValue({ admin: true });
      roomModelMock.claim
        .mockResolvedValueOnce({ status: "full" })
        .mockResolvedValueOnce({ status: "inactive" });
      const inactive = await postAs({ "x-token": "tok" });
      expect((await inactive.json()).code).toBe("ROOM_INACTIVE");

      roomModelMock.claim
        .mockResolvedValueOnce({ status: "full" })
        .mockResolvedValueOnce({ status: "already_in_other_room", roomName: "Sala 2" });
      const other = await postAs({ "x-token": "tok" });
      expect((await other.json()).code).toBe("ALREADY_IN_OTHER_ROOM");
    });
  });

  it("409 ROOM_INACTIVE", async () => {
    roomModelMock.claim.mockResolvedValue({ status: "inactive" });
    const res = await post("/rooms/1/claim", {});
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("ROOM_INACTIVE");
  });

  it("200: usa SOMENTE o usuário autenticado, emite room_claimed + rooms_updated", async () => {
    roomModelMock.claim.mockResolvedValue({ status: "ok", room: { id: 1 }, releasedRoomIds: [] });
    roomModelMock.formatWithOccupants.mockResolvedValue({ id: 1, occupied_count: 1 });

    const res = await post("/rooms/1/claim", { user_id: 999, operator_name: "Ana" }, { id: 5 });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, room: { id: 1, occupied_count: 1 } });
    expect(roomModelMock.claim).toHaveBeenCalledWith(1, 5, "Ana");
    expect(directory.remember).toHaveBeenCalledWith(5, undefined); // nome do corpo não é persistido
    expect(roomEvents.claimed).toHaveBeenCalledWith(1, 5);
    expect(roomEvents.roomsUpdated).toHaveBeenCalled();
  });

  it("falha do diretório de nomes (best-effort) não quebra o claim; claim negado não grava o nome", async () => {
    roomModelMock.claim.mockResolvedValue({ status: "ok", room: { id: 1 }, releasedRoomIds: [] });
    roomModelMock.formatWithOccupants.mockResolvedValue({});
    directory.remember.mockResolvedValueOnce(false);
    expect((await post("/rooms/1/claim", { operator_name: "Ana" }, { id: 5 })).status).toBe(200);
    roomModelMock.claim.mockResolvedValue({ status: "full" });
    directory.remember.mockClear();
    await post("/rooms/1/claim", { operator_name: "Ana" }, { id: 5 });
    expect(directory.remember).not.toHaveBeenCalled();
  });

  it("operator_name do corpo é só fallback (120 chars); o nome do servidor sempre prevalece", async () => {
    roomModelMock.claim.mockResolvedValue({ status: "ok", room: { id: 1 }, releasedRoomIds: [] });
    roomModelMock.formatWithOccupants.mockResolvedValue({});

    await post("/rooms/1/claim", { operator_name: "x".repeat(300) });
    expect(roomModelMock.claim).toHaveBeenLastCalledWith(1, 5, "x".repeat(120));

    // nome do barramento vence o do corpo (anti-spoof)
    await post("/rooms/1/claim", { operator_name: "Fulano Falso" }, { id: 5, fullname: "Maria Real" });
    expect(roomModelMock.claim).toHaveBeenLastCalledWith(1, 5, "Maria Real");
    await post("/rooms/1/claim", { operator_name: "Fulano Falso" }, { id: 5, name: "Nome do User" });
    expect(roomModelMock.claim).toHaveBeenLastCalledWith(1, 5, "Nome do User");

    await post("/rooms/1/claim", {}, { id: 5, fullname: "Maria Souza" });
    expect(roomModelMock.claim).toHaveBeenLastCalledWith(1, 5, "Maria Souza");

    await post("/rooms/1/claim", { operator_name: "   " }, { id: 5, displayName: "Zé" });
    expect(roomModelMock.claim).toHaveBeenLastCalledWith(1, 5, "Zé");

    await post("/rooms/1/claim", {}, { id: 5 });
    expect(roomModelMock.claim).toHaveBeenLastCalledWith(1, 5, undefined);
  });

  it("diretório persistente só recebe o nome autenticado, nunca o operator_name do corpo", async () => {
    roomModelMock.claim.mockResolvedValue({ status: "ok", room: { id: 1 }, releasedRoomIds: [] });
    roomModelMock.formatWithOccupants.mockResolvedValue({});

    await post("/rooms/1/claim", { operator_name: "Fulano Falso" }, { id: 5, fullname: "Maria Real" });
    expect(directory.remember).toHaveBeenLastCalledWith(5, "Maria Real");

    await post("/rooms/1/claim", { operator_name: "Fulano Falso" }, { id: 5 });
    expect(directory.remember).toHaveBeenLastCalledWith(5, undefined);
  });
});

describe("POST /rooms/:id/release", () => {
  it("401 sem operador identificado", async () => {
    const res = await post("/rooms/1/release", { user_id: 5 }, null);
    expect(res.status).toBe(401);
    expect(roomModelMock.release).not.toHaveBeenCalled();
  });

  it("200 was_occupant=true e emite room_released quando havia vaga", async () => {
    roomModelMock.release.mockResolvedValue(true);
    const res = await post("/rooms/1/release", { user_id: 999 });
    expect(await res.json()).toEqual({ success: true, was_occupant: true });
    expect(roomModelMock.release).toHaveBeenCalledWith(1, 5);
    expect(roomEvents.released).toHaveBeenCalledWith(1, 5, { forced: false });
    expect(roomEvents.roomsUpdated).toHaveBeenCalled();
  });

  it.each([["called"], ["in_service"]])("409 ROOM_HAS_ACTIVE_TICKET com senha %s na sala: não libera nem emite evento", async () => {
    roomModelMock.hasActiveTicket.mockResolvedValue(true);
    const res = await post("/rooms/1/release", {});
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("ROOM_HAS_ACTIVE_TICKET");
    expect(roomModelMock.hasActiveTicket).toHaveBeenCalledWith(1, 5, ["called", "in_service"]); // paused pode sair
    expect(roomModelMock.release).not.toHaveBeenCalled();
    expect(roomEvents.released).not.toHaveBeenCalled();
  });

  it("idempotente: 200 was_occupant=false e sem eventos quando não era ocupante", async () => {
    roomModelMock.release.mockResolvedValue(false);
    const res = await post("/rooms/1/release", {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, was_occupant: false });
    expect(roomEvents.released).not.toHaveBeenCalled();
  });
});

describe("POST /rooms/:id/heartbeat", () => {
  it("401 sem operador identificado", async () => {
    const res = await post("/rooms/1/heartbeat", {}, null);
    expect(res.status).toBe(401);
    expect(roomModelMock.touch).not.toHaveBeenCalled();
  });

  it("reason=ok com settings e server_time; ignora user_id do corpo e nunca faz claim", async () => {
    roomModelMock.touch.mockResolvedValue(true);
    const res = await post("/rooms/1/heartbeat", { user_id: 999 });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      occupant: true,
      reason: "ok",
      settings: { idle_timeout_s: 600, idle_warning_s: 60, heartbeat_interval_s: 15 },
    });
    expect(new Date(body.server_time).toString()).not.toBe("Invalid Date");
    expect(roomModelMock.touch).toHaveBeenCalledWith(1, 5, { idle: false });
    expect(roomModelMock.claim).not.toHaveBeenCalled();
  });

  it("repassa idle=true ao touch", async () => {
    roomModelMock.touch.mockResolvedValue(true);
    await post("/rooms/1/heartbeat", { idle: true });
    expect(roomModelMock.touch).toHaveBeenCalledWith(1, 5, { idle: true });
  });

  it("reason=released quando há lápide (derrubado pelo admin)", async () => {
    roomModelMock.touch.mockResolvedValue(false);
    setTombstone(1, 5, "released");
    const body = await (await post("/rooms/1/heartbeat", {})).json();
    expect(body).toMatchObject({ occupant: false, reason: "released" });
  });

  it("reason=expired quando a lápide é do sweeper", async () => {
    roomModelMock.touch.mockResolvedValue(false);
    setTombstone(1, 5, "expired");
    expect((await (await post("/rooms/1/heartbeat", {})).json()).reason).toBe("expired");
  });

  it("reason=inactive quando a sala está inativa (sem lápide)", async () => {
    roomModelMock.touch.mockResolvedValue(false);
    roomModelMock.findById.mockResolvedValue({ id: 1, isActive: false });
    expect((await (await post("/rooms/1/heartbeat", {})).json()).reason).toBe("inactive");
  });

  it("reason=expired por padrão (sala ativa ou inexistente)", async () => {
    roomModelMock.touch.mockResolvedValue(false);
    roomModelMock.findById.mockResolvedValueOnce({ id: 1, isActive: true });
    expect((await (await post("/rooms/1/heartbeat", {})).json()).reason).toBe("expired");
    roomModelMock.findById.mockResolvedValueOnce(null);
    expect((await (await post("/rooms/1/heartbeat", {})).json()).reason).toBe("expired");
  });
});

describe("POST /call-next — exige ocupação, nunca ocupa implicitamente", () => {
  it("401 sem operador identificado", async () => {
    const res = await post("/call-next", { room_id: 1, user_id: 5 }, null);
    expect(res.status).toBe(401);
  });

  it("404 quando a sala não existe", async () => {
    roomModelMock.findById.mockResolvedValue(null);
    const res = await post("/call-next", { room_id: 999 });
    expect(res.status).toBe(404);
    expect(roomModelMock.claim).not.toHaveBeenCalled();
  });

  it("409 NOT_OCCUPANT sem criar linha de ocupação nem chamar claim", async () => {
    roomModelMock.findById.mockResolvedValue({ id: 1, maxCapacity: 1 });
    roomModelMock.isOccupant.mockResolvedValue(false);

    const res = await post("/call-next", { room_id: 1, user_id: 77 });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("NOT_OCCUPANT");
    expect(body.error).toBeTruthy();
    expect(roomModelMock.isOccupant).toHaveBeenCalledWith(1, 5);
    expect(roomModelMock.claim).not.toHaveBeenCalled();
    expect(prismaMock.roomOccupancy.create).not.toHaveBeenCalled();
    expect(prismaMock.ticket.update).not.toHaveBeenCalled();
  });

  it("ocupante válido segue o fluxo (fila vazia => 404 Nenhuma senha na fila)", async () => {
    roomModelMock.findById.mockResolvedValue({ id: 1, maxCapacity: 1, priorityAlternationCount: 0 });
    roomModelMock.isOccupant.mockResolvedValue(true);
    prismaMock.ticket.count.mockResolvedValue(0);
    prismaMock.ticket.findMany.mockResolvedValue([]);

    const res = await post("/call-next", { room_id: 1 });

    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("Nenhuma senha na fila");
    expect(roomModelMock.claim).not.toHaveBeenCalled();
  });

  it("sala sem serviços vinculados não chama nada (404) e nem consulta a fila", async () => {
    roomModelMock.findById.mockResolvedValue({ id: 1, maxCapacity: 1, priorityAlternationCount: 0 });
    roomModelMock.isOccupant.mockResolvedValue(true);
    prismaMock.ticket.count.mockResolvedValue(0);
    prismaMock.ticket.findMany.mockClear();
    prismaMock.serviceRoom.findMany.mockResolvedValueOnce([]);

    const res = await post("/call-next", { room_id: 1 });

    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("Sala sem serviços vinculados");
    expect(prismaMock.ticket.findMany).not.toHaveBeenCalled();
    expect(prismaMock.ticket.updateMany).not.toHaveBeenCalled();
  });

  it("filtra a fila pelos serviços da sala e reivindica com updateMany condicional", async () => {
    roomModelMock.findById.mockResolvedValue({ id: 1, maxCapacity: 1, priorityAlternationCount: 0 });
    roomModelMock.isOccupant.mockResolvedValue(true);
    prismaMock.ticket.count.mockResolvedValue(0);
    prismaMock.ticket.findMany.mockResolvedValue([{ id: 10, isPriority: false }]);
    prismaMock.ticket.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.ticket.findUnique.mockResolvedValue({ id: 10, ticketNumber: "A001", createdAt: new Date() });

    const res = await post("/call-next", { room_id: 1 });

    expect(res.status).toBe(200);
    expect(prismaMock.ticket.findMany.mock.calls.at(-1)?.[0].where.serviceId).toEqual({ in: [5] });
    expect(prismaMock.ticket.updateMany.mock.calls.at(-1)?.[0].where).toEqual({ id: 10, status: "waiting" });
  });

  it("perdeu a corrida pela senha: tenta a próxima; se todas perdidas => 409", async () => {
    roomModelMock.findById.mockResolvedValue({ id: 1, maxCapacity: 1, priorityAlternationCount: 0 });
    roomModelMock.isOccupant.mockResolvedValue(true);
    prismaMock.ticket.count.mockResolvedValue(0);
    prismaMock.ticket.findMany.mockResolvedValue([{ id: 10, isPriority: false }]);
    prismaMock.ticket.updateMany.mockResolvedValue({ count: 0 });

    const res = await post("/call-next", { room_id: 1 });

    expect(res.status).toBe(409);
    expect(prismaMock.ticket.updateMany).toHaveBeenCalledTimes(3);
  });
});

describe("POST /tickets/:id/call — exige ocupação", () => {
  it("404 quando a sala não existe", async () => {
    roomModelMock.findById.mockResolvedValue(null);
    const res = await post("/tickets/42/call", { room_id: 999 });
    expect(res.status).toBe(404);
    expect(roomModelMock.claim).not.toHaveBeenCalled();
  });

  it("409 NOT_OCCUPANT sem criar ocupação", async () => {
    roomModelMock.findById.mockResolvedValue({ id: 1, maxCapacity: 1 });
    roomModelMock.isOccupant.mockResolvedValue(false);

    const res = await post("/tickets/42/call", { room_id: 1, user_id: 77 });

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("NOT_OCCUPANT");
    expect(roomModelMock.claim).not.toHaveBeenCalled();
    expect(prismaMock.roomOccupancy.create).not.toHaveBeenCalled();
  });

  it("401 sem operador identificado", async () => {
    const res = await post("/tickets/42/call", { room_id: 1 }, null);
    expect(res.status).toBe(401);
  });
});

const get = (path: string, user: unknown = { id: 5 }) =>
  buildApp().request(`/api/operator${path}`, {
    headers: user ? { "x-user": JSON.stringify(user) } : {},
  });

describe("POST /tickets/:id/call — chamada fora da ordem", () => {
  beforeEach(() => {
    roomModelMock.findById.mockResolvedValue({ id: 1, maxCapacity: 1, isActive: true });
    roomModelMock.isOccupant.mockResolvedValue(true);
    prismaMock.ticket.findMany.mockResolvedValue([]);
    prismaMock.serviceRoom.findMany.mockResolvedValue([{ serviceId: 5 }]);
    ticketModelMock.findById.mockResolvedValue({ id: 42, serviceId: 5, status: "waiting" });
    prismaMock.ticket.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.ticket.findUnique.mockResolvedValue({ id: 42, ticketNumber: "DS-015", serviceId: 5, currentStep: 1, createdAt: new Date(), service: { name: "S", color: "#000" }, room: { name: "R1" } });
  });

  it("motivo catalogado vai para o evento 'called' com o prefixo, sem texto livre", async () => {
    const res = await post("/tickets/42/call", { room_id: 1, out_of_order_reason: "necessidade_urgente" });
    expect(res.status).toBe(200);
    expect(recorder.record).toHaveBeenCalledWith(expect.objectContaining({ eventType: "called", reason: "Fora da ordem: Necessidade urgente" }));
  });

  it("chamada normal não grava motivo", async () => {
    await post("/tickets/42/call", { room_id: 1 });
    expect(recorder.record.mock.calls[0][0].reason).toBeNull();
  });

  it.each(["Fulano CPF 123", "", 5, {}])("motivo fora do catálogo (%j) => 400 e nada é chamado", async (bad) => {
    const res = await post("/tickets/42/call", { room_id: 1, out_of_order_reason: bad });
    expect(res.status).toBe(400);
    expect(prismaMock.ticket.updateMany).not.toHaveBeenCalled();
    expect(recorder.record).not.toHaveBeenCalled();
  });
});

describe("identidade do operador vem só do contexto autenticado (user_id forjado é ignorado)", () => {
  const FORGED = 999;
  const ticket = { id: 42, roomId: 1, status: "in_service", operatorId: 5, notes: null, currentStep: 1, workflowId: null };
  /** Status de origem válido de cada ação (o controller rejeita as demais com 409). */
  const statusFor = (action: string) => (action === "start" ? "called" : action === "resume" ? "paused" : "in_service");

  beforeEach(() => {
    ticketModelMock.findById.mockResolvedValue(ticket);
    roomModelMock.isOccupant.mockResolvedValue(true);
    roomModelMock.findById.mockResolvedValue({ id: 1, maxCapacity: 1, isActive: true });
  });

  it.each(["start", "pause", "resume", "absent", "cancel", "finish"])(
    "%s: usa o id autenticado e ignora user_id do corpo",
    async (action) => {
      prismaMock.ticket.count.mockResolvedValue(0);
      ticketModelMock.findById.mockResolvedValue({ ...ticket, status: statusFor(action) });
      const res = await post(`/tickets/42/${action}`, { user_id: FORGED });
      expect(res.status).toBe(200);
      expect(roomModelMock.isOccupant).toHaveBeenCalledWith(1, 5);
      expect(roomModelMock.isOccupant).not.toHaveBeenCalledWith(1, FORGED);
      expect(broadcastUpdate).toHaveBeenCalledWith(null, expect.objectContaining({ operatorId: 5 }));
    }
  );

  it.each(["start", "pause", "resume", "absent", "cancel", "finish", "recall"])(
    "%s: 401 'Operador não identificado.' sem autenticação mesmo com user_id no corpo",
    async (action) => {
      const res = await post(`/tickets/42/${action}`, { user_id: FORGED }, null);
      expect(res.status).toBe(401);
      expect((await res.json()).error).toBe("Operador não identificado.");
      expect(ticketModelMock.updateStatusIf).not.toHaveBeenCalled();
    }
  );

  it("start: 403 quando o autenticado não ocupa a sala, mesmo que user_id forjado ocupe", async () => {
    roomModelMock.isOccupant.mockImplementation(async (_r: number, id: number) => id === FORGED);
    const res = await post("/tickets/42/start", { user_id: FORGED });
    expect(res.status).toBe(403);
    expect(ticketModelMock.updateStatusIf).not.toHaveBeenCalled();
  });

  it.each(["start", "pause", "resume", "absent", "cancel", "finish", "recall", "forward"])(
    "%s: 403 para ticket sem sala (sem fallback legado), mesmo sendo o operatorId do ticket",
    async (action) => {
      const noRoom = { ...ticket, roomId: null, operatorId: 5 };
      ticketModelMock.findById.mockResolvedValue(noRoom);
      prismaMock.ticket.findUnique.mockResolvedValue({ ...noRoom, status: "called" });
      const res = await post(`/tickets/42/${action}`, {});
      expect(res.status).toBe(403);
      expect(ticketModelMock.updateStatusIf).not.toHaveBeenCalled();
      expect(broadcastUpdate).not.toHaveBeenCalled();
    }
  );

  it("recall: 404 quando o ticket não existe; 403 quando não ocupa a sala do ticket", async () => {
    prismaMock.ticket.findUnique.mockResolvedValue(null);
    expect((await post("/tickets/42/recall", {})).status).toBe(404);

    prismaMock.ticket.findUnique.mockResolvedValue({ id: 42, roomId: 1, status: "called", calledAt: null });
    roomModelMock.isOccupant.mockResolvedValue(false);
    expect((await post("/tickets/42/recall", {})).status).toBe(403);
    expect(ticketModelMock.updateStatusIf).not.toHaveBeenCalled();
  });

  it("forward: 404 quando o ticket não existe (não 500); 403 sem ocupação da sala", async () => {
    ticketModelMock.findById.mockResolvedValue(null);
    expect((await post("/tickets/42/forward", {})).status).toBe(404);

    ticketModelMock.findById.mockResolvedValue(ticket);
    roomModelMock.isOccupant.mockResolvedValue(false);
    expect((await post("/tickets/42/forward", {})).status).toBe(403);
    expect(ticketModelMock.updateStatusIf).not.toHaveBeenCalled();
  });

  it("recall: usa o id autenticado no broadcast", async () => {
    prismaMock.ticket.findUnique.mockResolvedValue({ id: 42, roomId: 1, status: "called", calledAt: null, ticketNumber: "A1", createdAt: new Date() });
    const res = await post("/tickets/42/recall", { user_id: FORGED });
    expect(res.status).toBe(200);
    expect(broadcastUpdate).toHaveBeenCalledWith(null, expect.objectContaining({ operatorId: 5 }));
  });

  it("forward: nota assinada com o id autenticado, não o do corpo; operator_name limitado a 120", async () => {
    await post("/tickets/42/forward", { user_id: FORGED, notes: "ok" });
    const saved = ticketModelMock.updateStatusIf.mock.calls[0][3].notes as string;
    expect(saved).toContain("Operador #5");
    expect(saved).not.toContain(String(FORGED));

    ticketModelMock.updateStatusIf.mockClear();
    await post("/tickets/42/forward", { notes: "ok", operator_name: "x".repeat(300) });
    const named = ticketModelMock.updateStatusIf.mock.calls[0][3].notes as string;
    expect(named).toContain("x".repeat(120));
    expect(named).not.toContain("x".repeat(121));
  });

  it("forward: 401 sem autenticação (nunca cai no operador do ticket nem no corpo)", async () => {
    const res = await post("/tickets/42/forward", { user_id: FORGED, notes: "ok" }, null);
    expect(res.status).toBe(401);
    expect(ticketModelMock.updateStatusIf).not.toHaveBeenCalled();
  });

  it("finish/cancel/forward: assinatura usa o nome do usuário autenticado, não o operator_name do corpo", async () => {
    const user = { id: 5, fullname: "Maria Real" };
    await post("/tickets/42/forward", { notes: "ok", operator_name: "Falso" }, user);
    expect(ticketModelMock.updateStatusIf.mock.calls[0][3].notes).toContain("Maria Real");
    expect(ticketModelMock.updateStatusIf.mock.calls[0][3].notes).not.toContain("Falso");

    ticketModelMock.updateStatusIf.mockClear();
    await post("/tickets/42/finish", { notes: "ok", operator_name: "Falso" }, user);
    expect(ticketModelMock.updateStatusIf.mock.calls[0][3].notes).toContain("Maria Real");

    ticketModelMock.updateStatusIf.mockClear();
    await post("/tickets/42/cancel", { notes: "motivo", operator_name: "Falso" }, user);
    expect(ticketModelMock.updateStatusIf.mock.calls[0][3].notes).toContain("Maria Real");
    expect(ticketModelMock.updateStatusIf.mock.calls[0][3].notes).not.toContain("Falso");
  });

  it("GET /state: 404 quando a sala não existe ou está inativa", async () => {
    roomModelMock.findById.mockResolvedValue(null);
    expect((await get("/state?room_id=1")).status).toBe(404);
    roomModelMock.findById.mockResolvedValue({ id: 1, isActive: false });
    expect((await get("/state?room_id=1")).status).toBe(404);
    expect(prismaMock.ticket.findMany).not.toHaveBeenCalled();
  });

  it("GET /state: itens da fila (waiting) não carregam notes", async () => {
    prismaMock.ticket.findMany
      .mockResolvedValueOnce([]) // ativos
      .mockResolvedValueOnce([]) // histórico
      .mockResolvedValueOnce([{ id: 9, notes: "dado clínico", ticketNumber: "A9", createdAt: new Date() }]); // fila
    prismaMock.ticket.count.mockResolvedValue(0);
    prismaMock.$queryRawUnsafe.mockResolvedValue([{ avg_seconds: null }]);
    const body = await (await get("/state?room_id=1")).json();
    expect(body.queue).toHaveLength(1);
    expect(body.queue[0]).not.toHaveProperty("notes");
    expect(body.queue[0].ticket_number).toBe("A9");
  });

  it("GET /state: ignora ?user_id= e filtra pelo id autenticado", async () => {
    prismaMock.ticket.findMany.mockResolvedValue([]);
    prismaMock.ticket.count.mockResolvedValue(0);
    prismaMock.$queryRawUnsafe.mockResolvedValue([{ avg_seconds: null }]);
    await get(`/state?room_id=1&user_id=${FORGED}`);
    const histWhere = prismaMock.ticket.findMany.mock.calls[1][0].where;
    // ausentes da sala: qualquer operador; demais itens: só do autenticado
    expect(histWhere.OR[0]).toEqual({ status: "absent", createdAt: expect.any(Object) });
    expect(histWhere.OR[1].operatorId).toBe(5);
    expect(prismaMock.$queryRawUnsafe.mock.calls[0]).toContain(5);
    expect(prismaMock.$queryRawUnsafe.mock.calls[0]).not.toContain(FORGED);
  });

  it("GET /state: 401 sem autenticação", async () => {
    const res = await get(`/state?room_id=1&user_id=${FORGED}`, null);
    expect(res.status).toBe(401);
  });
});

describe("instrumentação de eventos de ticket (analytics)", () => {
  const ticket = { id: 42, roomId: 1, status: "in_service", operatorId: 5, notes: null, currentStep: 1, workflowId: null, startedAt: null, pausedAt: null };

  beforeEach(() => {
    ticketModelMock.findById.mockResolvedValue(ticket);
    roomModelMock.isOccupant.mockResolvedValue(true);
    roomModelMock.findById.mockResolvedValue({ id: 1, maxCapacity: 1, isActive: true });
    prismaMock.ticket.count.mockResolvedValue(0);
  });

  it.each([
    ["start", "started"],
    ["pause", "paused"],
    ["resume", "resumed"],
    ["absent", "absent"],
    ["cancel", "cancelled"],
    ["finish", "finished"],
    ["forward", "forwarded"],
  ])("%s grava o evento %s depois do update", async (action, eventType) => {
    ticketModelMock.findById.mockResolvedValue({ ...ticket, status: action === "start" ? "called" : action === "resume" ? "paused" : "in_service" });
    const res = await post(`/tickets/42/${action}`, {});
    expect(res.status).toBe(200);
    expect(recorder.record).toHaveBeenCalledTimes(1);
    expect(recorder.record).toHaveBeenCalledWith(expect.objectContaining({ ticketId: 42, eventType, roomId: 1, operatorId: 5 }));
    // ordem: update do ticket antes do registro do evento
    expect(ticketModelMock.updateStatusIf.mock.invocationCallOrder[0]).toBeLessThan(recorder.record.mock.invocationCallOrder[0]);
  });

  it("finish de workflow com próxima etapa registra 'forwarded' (e não 'finished')", async () => {
    ticketModelMock.findById.mockResolvedValue({ ...ticket, workflowId: 3, currentStep: 1 });
    const { WorkflowModel } = await import("../../infra/Workflow.ts");
    (WorkflowModel as any).getMaxStep = vi.fn(async () => 3);
    await post("/tickets/42/finish", {});
    expect(recorder.record).toHaveBeenCalledWith(expect.objectContaining({ eventType: "forwarded", toStatus: "waiting" }));
  });

  it("cancel: texto livre do operador NUNCA vai para o evento (só motivo catalogado)", async () => {
    await post("/tickets/42/cancel", { notes: "Fulano de Tal CPF 123" });
    expect(recorder.record.mock.calls[0][0].reason).toBeNull();

    recorder.record.mockClear();
    prismaMock.roomCancelReason.findFirst.mockResolvedValue({ id: 9, label: "Desistência" });
    await post("/tickets/42/cancel", { notes: "livre", cancel_reason_id: 9 });
    expect(recorder.record.mock.calls[0][0].reason).toBe("Desistência");
  });

  it("cancel: cancel_reason_id inexistente + texto livre NÃO vaza texto para o evento", async () => {
    prismaMock.roomCancelReason.findFirst.mockResolvedValue(null);
    const res = await post("/tickets/42/cancel", { notes: "Fulano de Tal CPF 123", cancel_reason_id: 999 });
    expect(res.status).toBe(400); // motivo inexistente/de outra sala/inativo é recusado
    expect(recorder.record).not.toHaveBeenCalled();
    expect(ticketModelMock.updateStatusIf).not.toHaveBeenCalled();
  });

  it("cancel: motivo do SERVIÇO da senha é aceito e não consulta o catálogo antigo da sala", async () => {
    ticketModelMock.findById.mockResolvedValue({ ...ticket, serviceId: 5 });
    prismaMock.serviceCancelReason.findFirst.mockResolvedValue({ id: 31, label: "Inapto na triagem" });
    prismaMock.roomCancelReason.findFirst.mockClear();
    const res = await post("/tickets/42/cancel", { cancel_reason_id: 31 });
    expect(res.status).toBe(200);
    expect(prismaMock.serviceCancelReason.findFirst).toHaveBeenCalledWith({ where: { id: 31, serviceId: 5, isActive: true } });
    expect(prismaMock.roomCancelReason.findFirst).not.toHaveBeenCalled();
    expect(recorder.record.mock.calls[0][0].reason).toBe("Inapto na triagem");
  });

  it("GET cancel-reasons com serviceId devolve os do serviço; sem motivos no serviço, cai nos da sala", async () => {
    prismaMock.serviceCancelReason.findMany.mockResolvedValueOnce([{ id: 31, label: "Desistiu", sortOrder: 0 }]);
    let res = await buildApp().request("/api/operator/rooms/1/cancel-reasons?serviceId=5", { headers: { "x-user": JSON.stringify({ id: 5 }) } });
    expect(await res.json()).toEqual([{ id: 31, label: "Desistiu", sortOrder: 0 }]);
    expect(prismaMock.serviceCancelReason.findMany.mock.calls.at(-1)?.[0].where).toEqual({ serviceId: 5, isActive: true });

    prismaMock.ticket.findFirst = vi.fn(async () => ({ serviceId: 5 }));
    prismaMock.serviceCancelReason.findMany.mockResolvedValueOnce([{ id: 32, label: "Pela senha", sortOrder: 0 }]);
    res = await buildApp().request("/api/operator/rooms/1/cancel-reasons?ticketId=42", { headers: { "x-user": JSON.stringify({ id: 5 }) } });
    expect(await res.json()).toEqual([{ id: 32, label: "Pela senha", sortOrder: 0 }]);
    expect(prismaMock.ticket.findFirst).toHaveBeenCalledWith({ where: { id: 42, roomId: 1 }, select: { serviceId: true } });

    prismaMock.serviceCancelReason.findMany.mockResolvedValueOnce([]);
    prismaMock.roomCancelReason.findMany = vi.fn(async () => [{ id: 2, label: "Erro de cadastro", sortOrder: 0 }]);
    res = await buildApp().request("/api/operator/rooms/1/cancel-reasons?serviceId=5", { headers: { "x-user": JSON.stringify({ id: 5 }) } });
    expect(await res.json()).toEqual([{ id: 2, label: "Erro de cadastro", sortOrder: 0 }]);
  });

  it("alternância: a regra da etapa do fluxo vale sobre o valor antigo da sala", async () => {
    roomModelMock.findById.mockResolvedValue({ id: 1, maxCapacity: 1, priorityAlternationCount: 0 });
    roomModelMock.isOccupant.mockResolvedValue(true);
    prismaMock.ticket.count.mockResolvedValue(0);
    prismaMock.ticket.findMany.mockResolvedValue([]);
    prismaMock.workflowStepRoom.findFirst.mockResolvedValueOnce({ workflowStep: { priorityAlternationCount: 3 } });
    await post("/call-next", { room_id: 1 });
    const calls = prismaMock.ticket.findMany.mock.calls.map((c: any[]) => c[0]);
    expect(calls.some((q: any) => q.take === 3 && q.orderBy?.calledAt === "desc")).toBe(true);
  });

  it("recall grava 'recalled'", async () => {
    prismaMock.ticket.findUnique.mockResolvedValue({ id: 42, roomId: 1, status: "called", calledAt: null, currentStep: 1, ticketNumber: "A1", createdAt: new Date() });
    await post("/tickets/42/recall", {});
    expect(recorder.record).toHaveBeenCalledWith(expect.objectContaining({ eventType: "recalled", toStatus: "called" }));
  });

  it("ações rejeitadas (403) não registram evento", async () => {
    roomModelMock.isOccupant.mockResolvedValue(false);
    const res = await post("/tickets/42/start", {});
    expect(res.status).toBe(403);
    expect(recorder.record).not.toHaveBeenCalled();
  });
});
