import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

const getAll = vi.fn();
const update = vi.fn();
const findUsingDefaultMax = vi.fn();
const roomState = vi.fn();
const roomsUpdated = vi.fn();
const broadcastUpdate = vi.fn();

class SettingsValidationError extends Error {
  constructor(public fields: Record<string, string>) {
    super("Configurações inválidas");
  }
}

vi.mock("../../application/SettingsService.ts", () => ({
  SettingsService: { getAll, update },
  SettingsValidationError,
}));
vi.mock("../../infra/Room.ts", () => ({ RoomModel: { findUsingDefaultMax } }));
vi.mock("../../application/RoomEvents.ts", () => ({ RoomEvents: { roomState, roomsUpdated } }));
vi.mock("../../infra/realtime/websocket.ts", () => ({ broadcastUpdate }));

const { SettingsController } = await import("./SettingsController.ts");

function buildApp() {
  const app = new Hono<any>();
  app.use(async (c, next) => {
    c.set("user", { id: 42 });
    await next();
  });
  app.get("/settings", SettingsController.get);
  app.put("/settings", SettingsController.update);
  return app;
}

const put = (body: unknown) =>
  buildApp().request("/settings", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const SETTINGS = {
  default_max_operators: 2,
  occupancy_timeout_s: 90,
  idle_timeout_s: 600,
  idle_warning_s: 60,
  heartbeat_interval_s: 15,
  updated_at: null,
};

beforeEach(() => vi.resetAllMocks());

describe("SettingsController", () => {
  it("GET retorna as configurações", async () => {
    getAll.mockResolvedValue(SETTINGS);
    const res = await buildApp().request("/settings");
    expect(await res.json()).toEqual(SETTINGS);
  });

  it("PUT válido grava com o admin, emite settings_updated e room_state das salas sem override se o padrão mudou", async () => {
    update.mockResolvedValue({ settings: SETTINGS, defaultMaxChanged: true });
    findUsingDefaultMax.mockResolvedValue([{ id: 1 }, { id: 2 }]);

    const res = await put({ default_max_operators: 2 });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(SETTINGS);
    expect(update).toHaveBeenCalledWith({ default_max_operators: 2 }, 42);
    expect(broadcastUpdate).toHaveBeenCalledWith(
      null,
      expect.objectContaining({ type: "settings_updated", settings: SETTINGS })
    );
    expect(roomState).toHaveBeenCalledTimes(2);
    expect(roomsUpdated).toHaveBeenCalled();
  });

  it("PUT sem mudança no padrão global não emite room_state", async () => {
    update.mockResolvedValue({ settings: SETTINGS, defaultMaxChanged: false });
    await put({ idle_timeout_s: 300 });
    expect(broadcastUpdate).toHaveBeenCalledTimes(1);
    expect(roomState).not.toHaveBeenCalled();
  });

  it("PUT inválido => 400 {error, fields} sem broadcast", async () => {
    update.mockRejectedValue(new SettingsValidationError({ default_max_operators: "Mínimo 1" }));
    const res = await put({ default_max_operators: 0 });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Configurações inválidas", fields: { default_max_operators: "Mínimo 1" } });
    expect(broadcastUpdate).not.toHaveBeenCalled();
  });

  it("corpo JSON inválido vira null e é rejeitado pela validação", async () => {
    update.mockRejectedValue(new SettingsValidationError({ body: "Corpo inválido" }));
    const res = await put("{nao-json");
    expect(update).toHaveBeenCalledWith(null, 42);
    expect(res.status).toBe(400);
  });

  it("erros inesperados propagam (500 pelo handler global)", async () => {
    update.mockRejectedValue(new Error("db"));
    const res = await put({});
    expect(res.status).toBe(500);
  });
});
