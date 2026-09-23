import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const deleteStaleOccupancies = vi.fn();
const broadcastUpdate = vi.fn();

vi.mock("../models/Room.ts", () => ({
  RoomModel: { deleteStaleOccupancies },
}));

vi.mock("../lib/websocket.ts", () => ({
  broadcastUpdate,
}));

const { RoomOccupancySweeper } = await import("./RoomOccupancySweeper.ts");

beforeEach(() => {
  vi.clearAllMocks();
});

describe("RoomOccupancySweeper.sweep", () => {
  it("não faz broadcast quando não há ocupações expiradas", async () => {
    deleteStaleOccupancies.mockResolvedValue([]);

    const result = await RoomOccupancySweeper.sweep();

    expect(result).toEqual([]);
    expect(broadcastUpdate).not.toHaveBeenCalled();
  });

  it("emite um room_released por ocupação expirada + um rooms_updated", async () => {
    const expired = [
      { roomId: 1, operatorId: 10 },
      { roomId: 2, operatorId: 20 },
    ];
    deleteStaleOccupancies.mockResolvedValue(expired);

    const result = await RoomOccupancySweeper.sweep(123456);

    expect(result).toEqual(expired);
    expect(deleteStaleOccupancies).toHaveBeenCalledWith(123456);
    expect(broadcastUpdate).toHaveBeenCalledTimes(3);
    expect(broadcastUpdate).toHaveBeenNthCalledWith(1, null, {
      type: "room_released",
      room_id: 1,
      operator_id: 10,
      forced: false,
      expired: true,
    });
    expect(broadcastUpdate).toHaveBeenNthCalledWith(2, null, {
      type: "room_released",
      room_id: 2,
      operator_id: 20,
      forced: false,
      expired: true,
    });
    expect(broadcastUpdate).toHaveBeenNthCalledWith(3, null, { type: "rooms_updated" });
  });
});

describe("RoomOccupancySweeper.start", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("agenda sweep() a cada 10s via setInterval", async () => {
    deleteStaleOccupancies.mockResolvedValue([]);
    const setIntervalSpy = vi.spyOn(global, "setInterval");

    const handle = RoomOccupancySweeper.start();

    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 10_000);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(deleteStaleOccupancies).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(deleteStaleOccupancies).toHaveBeenCalledTimes(2);

    clearInterval(handle);
  });

  it("captura erros do sweep sem derrubar o agendamento", async () => {
    deleteStaleOccupancies.mockRejectedValueOnce(new Error("db down"));
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const handle = RoomOccupancySweeper.start();
    await vi.advanceTimersByTimeAsync(10_000);
    // Deixa a promise rejeitada (catch) resolver antes de asserir
    await Promise.resolve();
    await Promise.resolve();

    expect(consoleErrorSpy).toHaveBeenCalled();
    clearInterval(handle);
  });
});
