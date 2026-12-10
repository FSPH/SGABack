import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const deleteStaleOccupancies = vi.fn();
const released = vi.fn();
const roomsUpdated = vi.fn();

const empresasAtivas = vi.fn(async () => [{ id: 1 }]);
vi.mock("../../../../platform/db/prisma.ts", () => ({
  db: () => ({}),
  dbUnscoped: () => ({ empresaOperadora: { findMany: empresasAtivas } }),
}));

vi.mock("../Room.ts", () => ({
  RoomModel: { deleteStaleOccupancies },
}));

vi.mock("../../application/RoomEvents.ts", () => ({
  RoomEvents: { released, roomsUpdated },
}));

const { RoomOccupancySweeper } = await import("./RoomOccupancySweeper.ts");
const { getTombstone, clearAllTombstones } = await import("../../application/OccupancyTombstones.ts");

beforeEach(() => {
  vi.clearAllMocks();
  empresasAtivas.mockResolvedValue([{ id: 1 }]);
  clearAllTombstones();
});

describe("RoomOccupancySweeper.sweep", () => {
  it("não emite eventos quando não há ocupações expiradas", async () => {
    deleteStaleOccupancies.mockResolvedValue([]);

    const result = await RoomOccupancySweeper.sweep();

    expect(result).toEqual([]);
    expect(released).not.toHaveBeenCalled();
    expect(roomsUpdated).not.toHaveBeenCalled();
  });

  it("emite room_released{expired} só para as linhas removidas + um rooms_updated, e registra lápide", async () => {
    const expired = [
      { roomId: 1, operatorId: 10 },
      { roomId: 2, operatorId: 20 },
    ];
    deleteStaleOccupancies.mockResolvedValue(expired);

    const result = await RoomOccupancySweeper.sweep(123456);

    expect(result).toEqual(expired);
    expect(deleteStaleOccupancies).toHaveBeenCalledWith(123456);
    expect(released).toHaveBeenCalledTimes(2);
    expect(released).toHaveBeenNthCalledWith(1, 1, 10, { forced: false, expired: true });
    expect(released).toHaveBeenNthCalledWith(2, 2, 20, { forced: false, expired: true });
    expect(roomsUpdated).toHaveBeenCalledTimes(1);
    expect(getTombstone(1, 10, 123456)?.reason).toBe("expired");
  });

  it("varreduras concorrentes: a que não removeu nada não emite (atomicidade do RETURNING)", async () => {
    deleteStaleOccupancies.mockResolvedValueOnce([{ roomId: 1, operatorId: 10 }]).mockResolvedValueOnce([]);
    await Promise.all([RoomOccupancySweeper.sweep(), RoomOccupancySweeper.sweep()]);
    expect(released).toHaveBeenCalledTimes(1);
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

  it("varre uma vez por empresa ativa, cada uma no próprio contexto de tenant; falha de uma não impede as demais", async () => {
    const { currentEmpresaId } = await import("../../../../platform/tenant/tenantContext.ts");
    vi.spyOn(console, "error").mockImplementation(() => {});
    empresasAtivas.mockResolvedValue([{ id: 7 }, { id: 8 }, { id: 9 }]);
    const seen: number[] = [];
    deleteStaleOccupancies.mockImplementation(async () => {
      const id = currentEmpresaId();
      seen.push(id);
      if (id === 8) throw new Error("db down");
      return [];
    });
    await RoomOccupancySweeper.sweepAllEmpresas();
    expect(seen).toEqual([7, 8, 9]);
  });

  it("captura erros do sweep sem derrubar o agendamento", async () => {
    deleteStaleOccupancies.mockRejectedValueOnce(new Error("db down"));
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const handle = RoomOccupancySweeper.start();
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.resolve();
    await Promise.resolve();

    expect(consoleErrorSpy).toHaveBeenCalled();
    clearInterval(handle);
  });

  it("uma falha em um evento não descarta os demais e rooms_updated sai mesmo assim", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    deleteStaleOccupancies.mockResolvedValue([
      { roomId: 1, operatorId: 10 },
      { roomId: 2, operatorId: 20 },
    ]);
    released.mockRejectedValueOnce(new Error("boom"));

    await RoomOccupancySweeper.sweep(5);

    expect(released).toHaveBeenCalledTimes(2);
    expect(roomsUpdated).toHaveBeenCalledTimes(1);
  });
});
