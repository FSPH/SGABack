import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";

const roomModelMock = {
  findById: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  toggleActive: vi.fn(),
  forceRelease: vi.fn(),
  listOccupants: vi.fn(),
  findUsingDefaultMax: vi.fn(),
  delete: vi.fn(),
};
const roomEvents = {
  claimed: vi.fn(),
  released: vi.fn(),
  roomState: vi.fn(),
  roomsUpdated: vi.fn(),
};
const settingsController = { get: vi.fn(), update: vi.fn() };
const serviceModelMock = { getRooms: vi.fn() };

vi.mock("../../infra/Service.ts", () => ({ ServiceModel: serviceModelMock }));
vi.mock("../../infra/Room.ts", () => ({ RoomModel: roomModelMock }));
vi.mock("../../application/RoomEvents.ts", () => ({ RoomEvents: roomEvents }));
vi.mock("../../infra/realtime/websocket.ts", () => ({ broadcastUpdate: vi.fn(), isOperatorConnected: vi.fn() }));
// requireInTenant (recurso do caminho da empresa) consulta count: o recurso "existe" na empresa do contexto.
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => ({ service: { count: async () => 1 }, room: { count: async () => 1 } }) }));
vi.mock("./SettingsController.ts", () => ({ SettingsController: settingsController }));
vi.mock("../../application/SettingsService.ts", () => ({
  SettingsService: { getAll: vi.fn(async () => ({ default_max_operators: 1 })) },
}));
// Autenticação (barramento) é substituída; requireAdmin é o REAL.
vi.mock("../../../../platform/auth/authMiddleware.ts", async () => ({
  default: (await import("../../../../test/fakeAuth.ts")).barramentoLinksAuthMiddleware,
}));

const adminRoutes = (await import("../routes/admin.ts")).default;
const { clearAdminCache } = await import("../../../../platform/auth/providers/barramentoPermissions.ts");

function buildApp() {
  const app = new Hono();
  app.route("/api/admin", adminRoutes);
  return app;
}

const req = (method: string, path: string, body?: unknown, user: unknown = { id: 1 }) =>
  buildApp().request(`/api/admin${path}`, {
    method,
    headers: { "content-type": "application/json", "x-user": JSON.stringify(user) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(() => {
  vi.resetAllMocks();
  clearAdminCache();
  process.env.URL_AUTH_BARRAMENTO = "http://barramento.local";
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json([{ id_application: 9, path: "/admin" }])));
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("RBAC em /api/admin/*", () => {
  it("403 para não-administrador em qualquer rota admin", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json([{ id_application: 9, path: "/operador" }])));
    const res = await req("POST", "/rooms/1/release-occupant", {});
    expect(res.status).toBe(403);
    expect(roomModelMock.forceRelease).not.toHaveBeenCalled();
  });

  it("rotas de settings também são protegidas e delegam ao SettingsController para admin", async () => {
    settingsController.get.mockImplementation((c: any) => c.json({ ok: true }));
    expect((await req("GET", "/settings")).status).toBe(200);
    expect(settingsController.get).toHaveBeenCalled();

    clearAdminCache();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json([])));
    expect((await req("GET", "/settings")).status).toBe(403);
  });
});

describe("POST /rooms/:id/release-occupant", () => {
  it("404 quando a sala não existe", async () => {
    roomModelMock.findById.mockResolvedValue(null);
    const res = await req("POST", "/rooms/9/release-occupant", {});
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe("ROOM_NOT_FOUND");
  });

  it.each([["abc"], [0], [-1], [1.5], [true], ["5"]])("400 quando operator_id inválido (%s)", async (bad) => {
    roomModelMock.findById.mockResolvedValue({ id: 1 });
    const res = await req("POST", "/rooms/1/release-occupant", { operator_id: bad });
    expect(res.status).toBe(400);
    expect(roomModelMock.forceRelease).not.toHaveBeenCalled();
  });

  it("derruba um operador: evento forced com by_admin_id, auditoria estruturada e was_occupant", async () => {
    roomModelMock.findById.mockResolvedValue({ id: 1 });
    roomModelMock.forceRelease.mockResolvedValue([{ operatorId: 10 }]);
    roomModelMock.listOccupants.mockResolvedValue([]);

    const res = await req("POST", "/rooms/1/release-occupant", { operator_id: 10 }, { id: 77 });

    expect(await res.json()).toEqual({ success: true, was_occupant: true, occupants: [] });
    expect(roomModelMock.forceRelease).toHaveBeenCalledWith(1, 10);
    expect(roomEvents.released).toHaveBeenCalledWith(1, 10, { forced: true, by_admin_id: 77 });
    expect(roomEvents.roomsUpdated).toHaveBeenCalled();
    expect(console.info).toHaveBeenCalledWith(
      "[releaseOccupant]",
      JSON.stringify({ admin_id: 77, operator_id: 10, room_id: 1 })
    );
  });

  it("operator_id ausente (ou null) derruba todos, um evento por operador", async () => {
    roomModelMock.findById.mockResolvedValue({ id: 1 });
    roomModelMock.forceRelease.mockResolvedValue([{ operatorId: 10 }, { operatorId: 11 }]);
    roomModelMock.listOccupants.mockResolvedValue([]);

    await req("POST", "/rooms/1/release-occupant", { operator_id: null });

    expect(roomModelMock.forceRelease).toHaveBeenCalledWith(1, undefined);
    expect(roomEvents.released).toHaveBeenCalledTimes(2);
  });

  it("idempotente: sem ocupantes => was_occupant=false e sem eventos", async () => {
    roomModelMock.findById.mockResolvedValue({ id: 1 });
    roomModelMock.forceRelease.mockResolvedValue([]);
    roomModelMock.listOccupants.mockResolvedValue([]);

    const res = await req("POST", "/rooms/1/release-occupant", { operator_id: 10 });

    expect(res.status).toBe(200);
    expect((await res.json()).was_occupant).toBe(false);
    expect(roomEvents.released).not.toHaveBeenCalled();
    expect(roomEvents.roomsUpdated).not.toHaveBeenCalled();
  });
});

describe("PUT /rooms/:id — max_operators", () => {
  it("AUSENTE não altera max_operators (não envia a chave) nem emite room_state", async () => {
    const res = await req("PUT", "/rooms/1", { name: "Sala" });
    expect(res.status).toBe(200);
    expect(roomModelMock.update.mock.calls[0][1]).not.toHaveProperty("maxOperators");
    expect(roomEvents.roomState).not.toHaveBeenCalled();
  });

  it("null volta ao padrão global e emite room_state", async () => {
    await req("PUT", "/rooms/1", { name: "Sala", max_operators: null });
    expect(roomModelMock.update.mock.calls[0][1].maxOperators).toBeNull();
    expect(roomEvents.roomState).toHaveBeenCalledWith(1);
  });

  it("número válido (inclusive string numérica) vira override", async () => {
    await req("PUT", "/rooms/1", { max_operators: 3 });
    expect(roomModelMock.update.mock.calls[0][1].maxOperators).toBe(3);
    await req("PUT", "/rooms/1", { max_operators: "4" });
    expect(roomModelMock.update.mock.calls[1][1].maxOperators).toBe(4);
  });

  it.each([[0], [-2], [51], [1.5], ["x"], [""], [true]])("400 para max_operators inválido (%s)", async (bad) => {
    const res = await req("PUT", "/rooms/1", { max_operators: bad });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("INVALID_MAX_OPERATORS");
    expect(roomModelMock.update).not.toHaveBeenCalled();
  });
});

describe("POST /rooms (create)", () => {
  it("max_operators ausente => null (padrão global)", async () => {
    roomModelMock.create.mockResolvedValue({ id: 1 });
    const res = await req("POST", "/rooms", { unit_id: 1, name: "S", room_type: "sala", max_capacity: 1 });
    expect(res.status).toBe(200);
    expect(roomModelMock.create.mock.calls[0][0].maxOperators).toBeNull();
  });

  it("room_type fora do domínio (guiche/sala/consultorio) => 400 sem gravar", async () => {
    const res = await req("POST", "/rooms", { unit_id: 1, name: "S", room_type: "desk", max_capacity: 1 });
    expect(res.status).toBe(400);
    expect(roomModelMock.create).not.toHaveBeenCalled();
  });

  it("aceita override numérico e rejeita inválido", async () => {
    roomModelMock.create.mockResolvedValue({ id: 1 });
    await req("POST", "/rooms", { unit_id: 1, name: "S", max_operators: 2 });
    expect(roomModelMock.create.mock.calls[0][0].maxOperators).toBe(2);
    expect((await req("POST", "/rooms", { unit_id: 1, name: "S", max_operators: 0 })).status).toBe(400);
  });

  it("valida unit_id/name/max_capacity/priority_alternation_count (zod)", async () => {
    roomModelMock.create.mockResolvedValue({ id: 1 });
    const base = { unit_id: 1, name: "Guichê 1", room_type: "guiche", max_capacity: 2, priority_alternation_count: 3 };
    expect((await req("POST", "/rooms", base)).status).toBe(200);
    expect(roomModelMock.create.mock.calls[0][0]).toMatchObject({
      unitId: 1, name: "Guichê 1", maxCapacity: 2, priorityAlternationCount: 3,
    });

    for (const bad of [
      { ...base, unit_id: "abc" },
      { ...base, unit_id: 0 },
      { ...base, name: "   " },
      { ...base, name: "x".repeat(101) },
      { ...base, max_capacity: 0 },
      { ...base, max_capacity: 101 },
      { ...base, max_capacity: 1.5 },
      { ...base, priority_alternation_count: -1 },
      { ...base, priority_alternation_count: 101 },
    ]) {
      roomModelMock.create.mockClear();
      const res = await req("POST", "/rooms", bad);
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe("INVALID_ROOM");
      expect(roomModelMock.create).not.toHaveBeenCalled();
    }
  });

  it("aplica defaults (room_type guiche, capacidade 1, alternância 0) e aceita string numérica", async () => {
    roomModelMock.create.mockResolvedValue({ id: 1 });
    await req("POST", "/rooms", { unit_id: "3", name: "S" });
    expect(roomModelMock.create.mock.calls[0][0]).toMatchObject({
      unitId: 3, roomType: "guiche", maxCapacity: 1, priorityAlternationCount: 0,
    });
  });
});

describe("PUT /rooms/:id — validação e campos ausentes", () => {
  it("campo ausente NÃO altera can_finalize nem priority_alternation_count", async () => {
    await req("PUT", "/rooms/1", { name: "Sala" });
    const data = roomModelMock.update.mock.calls[0][1];
    expect(data).toEqual({ name: "Sala" });
    expect(data).not.toHaveProperty("canFinalize");
    expect(data).not.toHaveProperty("priorityAlternationCount");
  });

  it("campos presentes são atualizados", async () => {
    await req("PUT", "/rooms/1", { can_finalize: 1, priority_alternation_count: 4, max_capacity: 3 });
    expect(roomModelMock.update.mock.calls[0][1]).toEqual({ canFinalize: true, priorityAlternationCount: 4, maxCapacity: 3 });
    await req("PUT", "/rooms/1", { can_finalize: 0 });
    expect(roomModelMock.update.mock.calls[1][1]).toEqual({ canFinalize: false });
  });

  it("400 para valores fora de faixa e para id não numérico", async () => {
    expect((await req("PUT", "/rooms/1", { max_capacity: 500 })).status).toBe(400);
    expect((await req("PUT", "/rooms/1", { name: "" })).status).toBe(400);
    expect((await req("PUT", "/rooms/abc", { name: "x" })).status).toBe(400);
    expect((await req("POST", "/rooms/abc/toggle")).status).toBe(400);
    expect(roomModelMock.update).not.toHaveBeenCalled();
  });
});

describe("POST /rooms/:id/toggle", () => {
  it("404 quando a sala não existe", async () => {
    roomModelMock.toggleActive.mockResolvedValue(null);
    expect((await req("POST", "/rooms/1/toggle")).status).toBe(404);
  });

  it("desativar emite room_released{forced, reason:room_deactivated} por operador + room_state", async () => {
    roomModelMock.toggleActive.mockResolvedValue({
      room: { id: 1, isActive: false },
      removed: [{ operatorId: 10 }, { operatorId: 11 }],
    });

    const res = await req("POST", "/rooms/1/toggle", undefined, { id: 77 });

    expect(await res.json()).toEqual({ success: true, is_active: 0 });
    expect(roomEvents.released).toHaveBeenCalledTimes(2);
    expect(roomEvents.released).toHaveBeenCalledWith(1, 10, {
      forced: true,
      by_admin_id: 77,
      reason: "room_deactivated",
    });
    expect(roomEvents.roomState).toHaveBeenCalledWith(1);
  });

  it("ativar não emite room_released", async () => {
    roomModelMock.toggleActive.mockResolvedValue({ room: { id: 1, isActive: true }, removed: [] });
    const res = await req("POST", "/rooms/1/toggle");
    expect((await res.json()).is_active).toBe(1);
    expect(roomEvents.released).not.toHaveBeenCalled();
    expect(roomEvents.roomState).toHaveBeenCalledWith(1);
  });
});

describe("GET /services/:id/rooms", () => {
  it("expõe max_operators efetivo (override ou padrão global) e max_operators_override", async () => {
    serviceModelMock.getRooms.mockResolvedValue([
      { room: { id: 1, isActive: true, unitId: 1, roomType: "x", maxCapacity: 1, maxOperators: 3 } },
      { room: { id: 2, isActive: false, unitId: 1, roomType: "x", maxCapacity: 1, maxOperators: null } },
    ]);

    const body = await (await req("GET", "/services/9/rooms")).json();

    expect(body[0]).toMatchObject({ id: 1, max_operators: 3, max_operators_override: 3, is_active: 1 });
    expect(body[1]).toMatchObject({ id: 2, max_operators: 1, max_operators_override: null, is_active: 0 });
  });
});
