import { describe, it, expect, vi, beforeEach } from "vitest";
import { createPrismaMock } from "../test/prismaMock.ts";

const dbMock = createPrismaMock();

vi.mock("../lib/prisma.ts", () => ({
  db: () => dbMock,
}));

vi.mock("../lib/websocket.ts", () => ({
  isOperatorConnected: vi.fn(() => false),
}));

const { RoomModel, isOccupancyActive, OCCUPANCY_TIMEOUT_MS } = await import("./Room.ts");
const { isOperatorConnected } = await import("../lib/websocket.ts");

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.$transaction.mockImplementation(async (cb: any) => cb(dbMock));
});

describe("isOccupancyActive", () => {
  const now = 1_000_000;

  it("é ativa quando o heartbeat está bem dentro do limite", () => {
    const o = { updatedAt: new Date(now - 1_000) };
    expect(isOccupancyActive(o, now)).toBe(true);
  });

  it("é inativa exatamente no limite (now - updatedAt === timeout)", () => {
    const o = { updatedAt: new Date(now - OCCUPANCY_TIMEOUT_MS) };
    expect(isOccupancyActive(o, now)).toBe(false);
  });

  it("é ativa 1ms antes do limite", () => {
    const o = { updatedAt: new Date(now - OCCUPANCY_TIMEOUT_MS + 1) };
    expect(isOccupancyActive(o, now)).toBe(true);
  });

  it("é inativa quando passou do limite", () => {
    const o = { updatedAt: new Date(now - OCCUPANCY_TIMEOUT_MS - 1) };
    expect(isOccupancyActive(o, now)).toBe(false);
  });
});

describe("RoomModel.claim", () => {
  it("retorna not_found quando a sala não existe", async () => {
    dbMock.room.findUnique.mockResolvedValue(null);

    const result = await RoomModel.claim(999, 1);

    expect(result).toEqual({ status: "not_found" });
    expect(dbMock.roomOccupancy.create).not.toHaveBeenCalled();
  });

  it("renova o heartbeat (e nome) quando o operador já é ocupante", async () => {
    const room = { id: 1, maxOperators: 1 };
    const existing = { id: 55, roomId: 1, operatorId: 10, operatorName: "Old Name", updatedAt: new Date() };
    dbMock.room.findUnique.mockResolvedValue(room);
    dbMock.roomOccupancy.findMany.mockResolvedValue([existing]);

    const result = await RoomModel.claim(1, 10, "New Name");

    expect(result).toEqual({ status: "ok", room });
    expect(dbMock.roomOccupancy.update).toHaveBeenCalledWith({
      where: { id: 55 },
      data: expect.objectContaining({ operatorName: "New Name", updatedAt: expect.any(Date) }),
    });
    expect(dbMock.roomOccupancy.create).not.toHaveBeenCalled();
  });

  it("renova sem alterar o nome quando nenhum novo nome é enviado", async () => {
    const room = { id: 1, maxOperators: 1 };
    const existing = { id: 55, roomId: 1, operatorId: 10, operatorName: "Kept", updatedAt: new Date() };
    dbMock.room.findUnique.mockResolvedValue(room);
    dbMock.roomOccupancy.findMany.mockResolvedValue([existing]);

    await RoomModel.claim(1, 10);

    const call = dbMock.roomOccupancy.update.mock.calls[0][0];
    expect(call.data).not.toHaveProperty("operatorName");
  });

  it("recusa com full quando maxOperators=1 e já há 1 ocupante ativo", async () => {
    const room = { id: 1, maxOperators: 1 };
    const activeOccupant = { id: 1, roomId: 1, operatorId: 20, updatedAt: new Date() };
    dbMock.room.findUnique.mockResolvedValue(room);
    dbMock.roomOccupancy.findMany.mockResolvedValue([activeOccupant]);

    const result = await RoomModel.claim(1, 99);

    expect(result).toEqual({ status: "full" });
    expect(dbMock.roomOccupancy.create).not.toHaveBeenCalled();
    expect(dbMock.roomOccupancy.deleteMany).not.toHaveBeenCalled();
  });

  it("remove ocupação expirada e aceita quando maxOperators=1 e o único ocupante expirou", async () => {
    const room = { id: 1, maxOperators: 1 };
    const staleOccupant = {
      id: 1,
      roomId: 1,
      operatorId: 20,
      updatedAt: new Date(Date.now() - OCCUPANCY_TIMEOUT_MS - 5_000),
    };
    dbMock.room.findUnique.mockResolvedValue(room);
    dbMock.roomOccupancy.findMany.mockResolvedValue([staleOccupant]);

    const result = await RoomModel.claim(1, 99, "Novo");

    expect(result).toEqual({ status: "ok", room });
    expect(dbMock.roomOccupancy.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [1] } } });
    expect(dbMock.roomOccupancy.create).toHaveBeenCalledWith({
      data: { roomId: 1, operatorId: 99, operatorName: "Novo" },
    });
  });

  it("aceita quando maxOperators=2 e há apenas 1 ocupante ativo", async () => {
    const room = { id: 1, maxOperators: 2 };
    const activeOccupant = { id: 1, roomId: 1, operatorId: 20, updatedAt: new Date() };
    dbMock.room.findUnique.mockResolvedValue(room);
    dbMock.roomOccupancy.findMany.mockResolvedValue([activeOccupant]);

    const result = await RoomModel.claim(1, 30);

    expect(result).toEqual({ status: "ok", room });
    expect(dbMock.roomOccupancy.create).toHaveBeenCalledWith({
      data: { roomId: 1, operatorId: 30, operatorName: null },
    });
  });

  it("faz o lock pessimista da linha via SELECT ... FOR UPDATE", async () => {
    const room = { id: 1, maxOperators: 1 };
    dbMock.room.findUnique.mockResolvedValue(room);
    dbMock.roomOccupancy.findMany.mockResolvedValue([]);

    await RoomModel.claim(1, 30);

    expect(dbMock.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it("propaga a rejeição quando a transação falha", async () => {
    dbMock.$transaction.mockRejectedValueOnce(new Error("boom"));
    await expect(RoomModel.claim(1, 30)).rejects.toThrow("boom");
  });
});

describe("RoomModel.touch", () => {
  it("retorna true quando alguma linha foi atualizada", async () => {
    dbMock.roomOccupancy.updateMany.mockResolvedValue({ count: 1 });
    const result = await RoomModel.touch(1, 10);
    expect(result).toBe(true);
    expect(dbMock.roomOccupancy.updateMany).toHaveBeenCalledWith({
      where: { roomId: 1, operatorId: 10 },
      data: { updatedAt: expect.any(Date) },
    });
  });

  it("retorna false quando o operador não é (mais) ocupante", async () => {
    dbMock.roomOccupancy.updateMany.mockResolvedValue({ count: 0 });
    const result = await RoomModel.touch(1, 10);
    expect(result).toBe(false);
  });
});

describe("RoomModel.deleteStaleOccupancies", () => {
  it("não deleta nada quando não há expiradas", async () => {
    dbMock.roomOccupancy.findMany.mockResolvedValue([]);
    const result = await RoomModel.deleteStaleOccupancies();
    expect(result).toEqual([]);
    expect(dbMock.roomOccupancy.deleteMany).not.toHaveBeenCalled();
  });

  it("deleta e retorna as ocupações expiradas usando o cutoff correto", async () => {
    const now = 1_000_000_000;
    const expired = [{ id: 1 }, { id: 2 }];
    dbMock.roomOccupancy.findMany.mockResolvedValue(expired);

    const result = await RoomModel.deleteStaleOccupancies(now);

    expect(dbMock.roomOccupancy.findMany).toHaveBeenCalledWith({
      where: { updatedAt: { lt: new Date(now - OCCUPANCY_TIMEOUT_MS) } },
    });
    expect(dbMock.roomOccupancy.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [1, 2] } } });
    expect(result).toEqual(expired);
  });
});

describe("RoomModel.formatWithOccupants", () => {
  it("calcula occupants_active, is_occupied e operator_id/name a partir do 1º ativo", async () => {
    const now = new Date();
    const staleDate = new Date(now.getTime() - OCCUPANCY_TIMEOUT_MS - 1_000);
    dbMock.roomOccupancy.findMany.mockResolvedValue([
      { id: 1, roomId: 5, operatorId: 10, operatorName: "Ana", claimedAt: now, updatedAt: now },
      { id: 2, roomId: 5, operatorId: 11, operatorName: "Bia", claimedAt: now, updatedAt: staleDate },
    ]);
    (isOperatorConnected as any).mockImplementation((id: number) => id === 10);

    const room = {
      id: 5,
      isActive: true,
      canFinalize: false,
      unitId: 2,
      roomType: "consult",
      maxCapacity: 3,
      maxOperators: 2,
      priorityAlternationCount: 0,
    };

    const formatted = await RoomModel.formatWithOccupants(room);

    expect(formatted.occupants_active).toBe(1);
    expect(formatted.operator_id).toBe(10);
    expect(formatted.operator_name).toBe("Ana");
    expect(formatted.is_occupied).toBe(0); // 1 ativo < maxOperators=2
    expect(formatted.occupants).toHaveLength(2);
    expect(formatted.occupants[0]).toMatchObject({ operator_id: 10, active: true, online: true });
    expect(formatted.occupants[1]).toMatchObject({ operator_id: 11, active: false, online: false });
  });

  it("marca is_occupied=1 quando ativos >= maxOperators", async () => {
    const now = new Date();
    dbMock.roomOccupancy.findMany.mockResolvedValue([
      { id: 1, roomId: 5, operatorId: 10, operatorName: "Ana", claimedAt: now, updatedAt: now },
    ]);
    (isOperatorConnected as any).mockReturnValue(false);

    const room = { id: 5, isActive: true, canFinalize: false, unitId: 1, roomType: "x", maxCapacity: 1, maxOperators: 1 };
    const formatted = await RoomModel.formatWithOccupants(room);

    expect(formatted.is_occupied).toBe(1);
    expect(formatted.operator_id).toBe(10);
  });

  it("usa operator_id/name nulos e occupants_active=0 quando não há ocupantes", async () => {
    dbMock.roomOccupancy.findMany.mockResolvedValue([]);
    const room = { id: 5, isActive: true, canFinalize: false, unitId: 1, roomType: "x", maxCapacity: 1, maxOperators: 1 };
    const formatted = await RoomModel.formatWithOccupants(room);

    expect(formatted.occupants_active).toBe(0);
    expect(formatted.operator_id).toBeNull();
    expect(formatted.operator_name).toBeNull();
    expect(formatted.is_occupied).toBe(0);
  });
});
