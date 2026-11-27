import { describe, it, expect, vi, beforeEach } from "vitest";

const getOccupancyState = vi.fn();
const broadcastUpdate = vi.fn();

vi.mock("../infra/Room.ts", () => ({ RoomModel: { getOccupancyState } }));
vi.mock("../infra/realtime/websocket.ts", () => ({ broadcastUpdate }));

const { RoomEvents } = await import("./RoomEvents.ts");

const STATE = {
  is_active: true,
  max_operators: 2,
  max_operators_override: null,
  occupants: [{ operator_id: 10, active: true }],
  occupied_count: 1,
};

beforeEach(() => vi.resetAllMocks());

describe("RoomEvents", () => {
  it("claimed: envelope com ts, occupants, occupied_count e max_operators", async () => {
    getOccupancyState.mockResolvedValue(STATE);
    await RoomEvents.claimed(1, 10);
    expect(broadcastUpdate).toHaveBeenCalledWith(null, {
      type: "room_claimed",
      room_id: 1,
      ts: expect.any(String),
      operator_id: 10,
      occupants: STATE.occupants,
      occupied_count: 1,
      max_operators: 2,
    });
  });

  it("released: flags padrão e flags informadas (forced/by_admin_id/reason)", async () => {
    getOccupancyState.mockResolvedValue(STATE);

    await RoomEvents.released(1, 10);
    expect(broadcastUpdate.mock.calls[0][1]).toMatchObject({
      type: "room_released", forced: false, expired: false, by_admin_id: null,
    });
    expect(broadcastUpdate.mock.calls[0][1]).not.toHaveProperty("reason");

    await RoomEvents.released(1, 10, { forced: true, by_admin_id: 7, reason: "room_deactivated" });
    expect(broadcastUpdate.mock.calls[1][1]).toMatchObject({
      forced: true, by_admin_id: 7, reason: "room_deactivated",
    });
  });

  it("released: sala inexistente gera estado vazio", async () => {
    getOccupancyState.mockResolvedValue(null);
    await RoomEvents.released(1, 10, { expired: true });
    expect(broadcastUpdate.mock.calls[0][1]).toMatchObject({
      expired: true, occupants: [], occupied_count: 0, max_operators: null,
    });
  });

  it("roomState: is_active, max efetivo/override, occupants e occupied_count", async () => {
    getOccupancyState.mockResolvedValue(STATE);
    await RoomEvents.roomState(1);
    expect(broadcastUpdate).toHaveBeenCalledWith(null, {
      type: "room_state",
      room_id: 1,
      ts: expect.any(String),
      is_active: true,
      max_operators: 2,
      max_operators_override: null,
      occupants: STATE.occupants,
      occupied_count: 1,
    });
  });

  it("roomState: não emite para sala inexistente", async () => {
    getOccupancyState.mockResolvedValue(null);
    await RoomEvents.roomState(1);
    expect(broadcastUpdate).not.toHaveBeenCalled();
  });

  it("roomsUpdated emite o fallback", async () => {
    await RoomEvents.roomsUpdated();
    expect(broadcastUpdate).toHaveBeenCalledWith(null, { type: "rooms_updated" });
  });
});
