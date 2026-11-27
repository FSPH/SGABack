import { describe, it, expect, vi, beforeEach } from "vitest";

/** Os antigos `it.fails` foram convertidos após as correções. */
const roomModel = { deleteStaleOccupancies: vi.fn() };
const roomEvents = { released: vi.fn(), roomsUpdated: vi.fn() };

vi.mock("../Room.ts", () => ({ RoomModel: roomModel }));
vi.mock("../../application/RoomEvents.ts", () => ({ RoomEvents: roomEvents }));

const { RoomOccupancySweeper } = await import("./RoomOccupancySweeper.ts");
const { getTombstone, clearAllTombstones } = await import("../../application/OccupancyTombstones.ts");

const NOW = 1_700_000_000_000;
const expired = (extra: any = {}) => ({
  id: 1, roomId: 1, operatorId: 10, operatorName: "A", claimedAt: new Date(NOW - 1e6), updatedAt: new Date(NOW - 1e5), idle: false, ...extra,
});

beforeEach(() => {
  vi.resetAllMocks();
  clearAllTombstones();
  roomEvents.released.mockResolvedValue(undefined);
  roomEvents.roomsUpdated.mockResolvedValue(undefined);
});

describe("RoomOccupancySweeper: comportamento básico", () => {
  it("sem expiradas: nada é emitido", async () => {
    roomModel.deleteStaleOccupancies.mockResolvedValue([]);
    expect(await RoomOccupancySweeper.sweep(NOW)).toEqual([]);
    expect(roomEvents.released).not.toHaveBeenCalled();
    expect(roomEvents.roomsUpdated).not.toHaveBeenCalled();
  });

  it("expiradas: tombstone 'expired' por operador, released(expired:true) e roomsUpdated uma vez", async () => {
    roomModel.deleteStaleOccupancies.mockResolvedValue([expired(), expired({ id: 2, roomId: 2, operatorId: 11 })]);
    await RoomOccupancySweeper.sweep(NOW);
    expect(getTombstone(1, 10, NOW)?.reason).toBe("expired");
    expect(getTombstone(2, 11, NOW)?.reason).toBe("expired");
    expect(roomEvents.released).toHaveBeenCalledWith(1, 10, { forced: false, expired: true });
    expect(roomEvents.roomsUpdated).toHaveBeenCalledTimes(1);
  });

  it("falha ao notificar uma sala não impede as demais nem o roomsUpdated", async () => {
    roomModel.deleteStaleOccupancies.mockResolvedValue([expired(), expired({ id: 2, roomId: 2, operatorId: 11 })]);
    roomEvents.released.mockRejectedValueOnce(new Error("ws down"));
    await RoomOccupancySweeper.sweep(NOW);
    expect(roomEvents.released).toHaveBeenCalledTimes(2);
    expect(roomEvents.roomsUpdated).toHaveBeenCalledTimes(1);
  });
});

describe("7. Senha ativa do operador cuja ocupação venceu", () => {
  // A preservação (NOT EXISTS em tickets, teto de 30 min) é feita atomicamente no DELETE de
  // RoomModel.deleteStaleOccupancies (ver Room.robustness.test.ts): o sweeper só notifica o que foi removido.
  it("ocupação preservada pelo DELETE (nada removido) não gera tombstone, evento nem roomsUpdated", async () => {
    roomModel.deleteStaleOccupancies.mockResolvedValue([]);
    await RoomOccupancySweeper.sweep(NOW);
    expect(getTombstone(1, 10, NOW)).toBeNull();
    expect(roomEvents.released).not.toHaveBeenCalled();
    expect(roomEvents.roomsUpdated).not.toHaveBeenCalled();
  });
});
