import { describe, it, expect, vi, beforeEach } from "vitest";
import { createPrismaMock } from "../../../test/prismaMock.ts";

const dbMock = createPrismaMock();
const TIMEOUT_MS = 90_000;

vi.mock("../../../platform/db/prisma.ts", () => ({
  db: () => dbMock,
}));

vi.mock("./realtime/websocket.ts", () => ({
  isOperatorConnected: vi.fn(() => false),
}));

vi.mock("../application/SettingsService.ts", () => ({
  SettingsService: {
    getOccupancyTimeoutMs: vi.fn(async () => 90_000),
    resolveMaxOperators: vi.fn(async (room: any) => room.maxOperators ?? 1),
  },
}));

const { RoomModel, isOccupancyActive } = await import("./Room.ts");
const { isOperatorConnected } = await import("./realtime/websocket.ts");
const { getTombstone, clearAllTombstones, setTombstone } = await import("../application/OccupancyTombstones.ts");

beforeEach(() => {
  vi.resetAllMocks();
  clearAllTombstones();
  dbMock.$transaction.mockImplementation(async (cb: any) => cb(dbMock));
});

const activeRoom = (extra: any = {}) => ({ id: 1, isActive: true, maxOperators: 1, ...extra });

describe("isOccupancyActive", () => {
  const now = 1_000_000;

  it("é ativa quando o heartbeat está bem dentro do limite", () => {
    expect(isOccupancyActive({ updatedAt: new Date(now - 1_000) }, TIMEOUT_MS, now)).toBe(true);
  });

  it("é inativa exatamente no limite", () => {
    expect(isOccupancyActive({ updatedAt: new Date(now - TIMEOUT_MS) }, TIMEOUT_MS, now)).toBe(false);
  });

  it("é ativa 1ms antes do limite", () => {
    expect(isOccupancyActive({ updatedAt: new Date(now - TIMEOUT_MS + 1) }, TIMEOUT_MS, now)).toBe(true);
  });

  it("é inativa quando passou do limite", () => {
    expect(isOccupancyActive({ updatedAt: new Date(now - TIMEOUT_MS - 1) }, TIMEOUT_MS, now)).toBe(false);
  });
});

describe("RoomModel.claim", () => {
  it("retorna not_found quando a sala não existe", async () => {
    dbMock.room.findUnique.mockResolvedValue(null);
    expect(await RoomModel.claim(999, 1)).toEqual({ status: "not_found" });
    expect(dbMock.roomOccupancy.create).not.toHaveBeenCalled();
  });

  it("rejeita sala inativa sem criar ocupação", async () => {
    dbMock.room.findUnique.mockResolvedValue(activeRoom({ isActive: false }));
    expect(await RoomModel.claim(1, 1)).toEqual({ status: "inactive" });
    expect(dbMock.roomOccupancy.create).not.toHaveBeenCalled();
  });

  it("renova heartbeat, nome e zera idle quando o operador já é ocupante", async () => {
    const room = activeRoom();
    dbMock.room.findUnique.mockResolvedValue(room);
    dbMock.roomOccupancy.findMany.mockResolvedValue([
      { id: 55, roomId: 1, operatorId: 10, operatorName: "Old", updatedAt: new Date() },
    ]);

    const result = await RoomModel.claim(1, 10, "New Name");

    expect(result).toEqual({ status: "ok", room, releasedRoomIds: [] });
    expect(dbMock.roomOccupancy.update).toHaveBeenCalledWith({
      where: { id: 55 },
      data: expect.objectContaining({ operatorName: "New Name", idle: false, updatedAt: expect.any(Date) }),
    });
    expect(dbMock.roomOccupancy.create).not.toHaveBeenCalled();
  });

  it("renova sem alterar o nome quando nenhum novo nome é enviado", async () => {
    dbMock.room.findUnique.mockResolvedValue(activeRoom());
    dbMock.roomOccupancy.findMany.mockResolvedValue([
      { id: 55, roomId: 1, operatorId: 10, operatorName: "Kept", updatedAt: new Date() },
    ]);
    await RoomModel.claim(1, 10);
    expect(dbMock.roomOccupancy.update.mock.calls[0][0].data).not.toHaveProperty("operatorName");
  });

  it("recusa com full quando o máximo efetivo já foi atingido", async () => {
    dbMock.room.findUnique.mockResolvedValue(activeRoom());
    dbMock.roomOccupancy.findMany.mockResolvedValue([{ id: 1, roomId: 1, operatorId: 20, updatedAt: new Date() }]);

    expect(await RoomModel.claim(1, 99)).toEqual({ status: "full" });
    expect(dbMock.roomOccupancy.create).not.toHaveBeenCalled();
    expect(dbMock.roomOccupancy.deleteMany).not.toHaveBeenCalled();
  });

  it("allowOverMax: entra como ocupante adicional acima do máximo, sem apagar ninguém nem mexer no max", async () => {
    const room = activeRoom({ maxOperators: 1 });
    dbMock.room.findUnique.mockResolvedValue(room);
    dbMock.roomOccupancy.findMany.mockResolvedValue([{ id: 1, roomId: 1, operatorId: 20, updatedAt: new Date() }]);

    const result = await RoomModel.claim(1, 99, "Adm", { allowOverMax: true });

    expect(result).toEqual({ status: "ok", room, releasedRoomIds: [] });
    expect(dbMock.roomOccupancy.create).toHaveBeenCalledWith({ data: { roomId: 1, operatorId: 99, operatorName: "Adm" } });
    expect(dbMock.roomOccupancy.deleteMany).not.toHaveBeenCalled();
  });

  it("allowOverMax não burla sala inativa", async () => {
    dbMock.room.findUnique.mockResolvedValue(activeRoom({ isActive: false }));
    expect(await RoomModel.claim(1, 99, undefined, { allowOverMax: true })).toEqual({ status: "inactive" });
    expect(dbMock.roomOccupancy.create).not.toHaveBeenCalled();
  });

  it("allowOverMax mantém ALREADY_IN_OTHER_ROOM quando há senha ativa em outra sala", async () => {
    dbMock.room.findUnique.mockImplementation(async ({ where }: any) => activeRoom({ id: where.id, name: "Sala 1", maxOperators: 1 }));
    dbMock.roomOccupancy.findMany.mockImplementation(async ({ where }: any) =>
      where.operatorId ? [{ id: 7, roomId: 1, operatorId: 10 }] : [{ id: 8, roomId: 2, operatorId: 20, updatedAt: new Date() }]);
    dbMock.ticket.findFirst.mockResolvedValue({ roomId: 1 });

    expect(await RoomModel.claim(2, 10, undefined, { allowOverMax: true })).toEqual({ status: "already_in_other_room", roomName: "Sala 1" });
    expect(dbMock.roomOccupancy.create).not.toHaveBeenCalled();
  });

  it("usa o padrão global quando a sala não tem override (maxOperators null)", async () => {
    // mock de resolveMaxOperators: null => 1
    dbMock.room.findUnique.mockResolvedValue(activeRoom({ maxOperators: null }));
    dbMock.roomOccupancy.findMany.mockResolvedValue([{ id: 1, roomId: 1, operatorId: 20, updatedAt: new Date() }]);
    expect(await RoomModel.claim(1, 99)).toEqual({ status: "full" });
  });

  it("remove ocupação expirada e aceita quando o único ocupante expirou", async () => {
    const room = activeRoom();
    dbMock.room.findUnique.mockResolvedValue(room);
    dbMock.roomOccupancy.findMany.mockResolvedValue([
      { id: 1, roomId: 1, operatorId: 20, updatedAt: new Date(Date.now() - TIMEOUT_MS - 5_000) },
    ]);

    const result = await RoomModel.claim(1, 99, "Novo");

    expect(result).toEqual({ status: "ok", room, releasedRoomIds: [] });
    expect(dbMock.roomOccupancy.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [1] } } });
    expect(dbMock.roomOccupancy.create).toHaveBeenCalledWith({
      data: { roomId: 1, operatorId: 99, operatorName: "Novo" },
    });
  });

  it("aceita quando maxOperators=2 e há apenas 1 ocupante ativo", async () => {
    dbMock.room.findUnique.mockResolvedValue(activeRoom({ maxOperators: 2 }));
    dbMock.roomOccupancy.findMany.mockResolvedValue([{ id: 1, roomId: 1, operatorId: 20, updatedAt: new Date() }]);

    const result = await RoomModel.claim(1, 30);

    expect(result.status).toBe("ok");
    expect(dbMock.roomOccupancy.create).toHaveBeenCalledWith({
      data: { roomId: 1, operatorId: 30, operatorName: null },
    });
  });

  it("max_operators reduzido abaixo da ocupação não derruba ninguém, só bloqueia novos claims", async () => {
    dbMock.room.findUnique.mockResolvedValue(activeRoom({ maxOperators: 1 }));
    dbMock.roomOccupancy.findMany.mockResolvedValue([
      { id: 1, roomId: 1, operatorId: 20, updatedAt: new Date() },
      { id: 2, roomId: 1, operatorId: 21, updatedAt: new Date() },
    ]);
    expect(await RoomModel.claim(1, 30)).toEqual({ status: "full" });
    expect(dbMock.roomOccupancy.deleteMany).not.toHaveBeenCalled();
  });

  it("limpa a lápide do operador após um claim bem-sucedido", async () => {
    setTombstone(1, 30, "released");
    dbMock.room.findUnique.mockResolvedValue(activeRoom());
    dbMock.roomOccupancy.findMany.mockResolvedValue([]);
    await RoomModel.claim(1, 30);
    expect(getTombstone(1, 30)).toBeNull();
  });

  it("faz o lock pessimista da linha (FOR UPDATE) e o advisory lock do operador", async () => {
    dbMock.room.findUnique.mockResolvedValue(activeRoom());
    dbMock.roomOccupancy.findMany.mockResolvedValue([]);
    await RoomModel.claim(1, 30);
    const sqls = dbMock.$queryRaw.mock.calls.map((c: any) => (c[0] as string[]).join("?"));
    expect(sqls).toHaveLength(2);
    expect(sqls[0]).toContain("pg_advisory_xact_lock");
    // pg_advisory_xact_lock devolve `void`: o Prisma não desserializa essa coluna em $queryRaw (500 em prod), então o SELECT faz cast.
    expect(sqls[0]).toContain("::text");
    expect(dbMock.$queryRaw.mock.calls[0].slice(1)).toEqual([1, 30]); // serializa claims do MESMO operador, por (empresa, operador)
    expect(sqls[1]).toContain("FOR UPDATE");
  });

  it("libera ocupações do operador em outras salas ao ocupar a nova (uma sala por vez)", async () => {
    const room = activeRoom({ id: 2 });
    dbMock.room.findUnique.mockResolvedValue(room);
    dbMock.roomOccupancy.findMany.mockImplementation(async ({ where }: any) =>
      where.operatorId ? [{ id: 7, roomId: 1, operatorId: 10 }] : []);
    dbMock.ticket.findFirst.mockResolvedValue(null);
    dbMock.roomOccupancy.create.mockResolvedValue({});

    const result = await RoomModel.claim(2, 10);

    expect(result).toEqual({ status: "ok", room, releasedRoomIds: [1] });
    expect(dbMock.roomOccupancy.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [7] } } });
    expect(dbMock.roomOccupancy.create).toHaveBeenCalled();
  });

  it("recusa (already_in_other_room) quando há senha called/in_service/paused em outra sala; nada é removido nem criado", async () => {
    dbMock.room.findUnique.mockImplementation(async ({ where }: any) => activeRoom({ id: where.id, name: where.id === 1 ? "Sala 1" : "Sala 2" }));
    dbMock.roomOccupancy.findMany.mockImplementation(async ({ where }: any) =>
      where.operatorId ? [{ id: 7, roomId: 1, operatorId: 10 }] : []);
    dbMock.ticket.findFirst.mockResolvedValue({ roomId: 1 });

    expect(await RoomModel.claim(2, 10)).toEqual({ status: "already_in_other_room", roomName: "Sala 1" });
    expect(dbMock.ticket.findFirst.mock.calls[0][0].where).toMatchObject({
      operatorId: 10, roomId: { in: [1] }, status: { in: ["called", "in_service", "paused"] },
    });
    expect(dbMock.roomOccupancy.deleteMany).not.toHaveBeenCalled();
    expect(dbMock.roomOccupancy.create).not.toHaveBeenCalled();
  });

  it("renovação na mesma sala também libera outras salas; sala cheia NÃO libera nada", async () => {
    const room = activeRoom({ id: 2 });
    dbMock.room.findUnique.mockResolvedValue(room);
    dbMock.ticket.findFirst.mockResolvedValue(null);
    dbMock.roomOccupancy.findMany.mockImplementation(async ({ where }: any) =>
      where.operatorId
        ? [{ id: 7, roomId: 1, operatorId: 10 }, { id: 8, roomId: 2, operatorId: 10 }]
        : [{ id: 8, roomId: 2, operatorId: 10, updatedAt: new Date() }]);
    expect(await RoomModel.claim(2, 10)).toEqual({ status: "ok", room, releasedRoomIds: [1] });

    dbMock.roomOccupancy.deleteMany.mockClear();
    dbMock.roomOccupancy.findMany.mockImplementation(async ({ where }: any) =>
      where.operatorId ? [{ id: 7, roomId: 1, operatorId: 10 }] : [{ id: 9, roomId: 2, operatorId: 99, updatedAt: new Date() }]);
    expect((await RoomModel.claim(2, 10)).status).toBe("full");
    expect(dbMock.roomOccupancy.deleteMany).not.toHaveBeenCalled();
  });

  it("propaga a rejeição quando a transação falha", async () => {
    dbMock.$transaction.mockRejectedValueOnce(new Error("boom"));
    await expect(RoomModel.claim(1, 30)).rejects.toThrow("boom");
  });
});

describe("RoomModel.touch", () => {
  it("heartbeat ativo: renova updatedAt, zera idle e respeita o TTL", async () => {
    dbMock.roomOccupancy.updateMany.mockResolvedValue({ count: 1 });
    expect(await RoomModel.touch(1, 10)).toBe(true);
    const arg = dbMock.roomOccupancy.updateMany.mock.calls[0][0];
    expect(arg.where).toMatchObject({ roomId: 1, operatorId: 10, updatedAt: { gt: expect.any(Date) } });
    expect(arg.data).toEqual({ updatedAt: expect.any(Date), idle: false });
  });

  it("retorna false quando o operador não é (mais) ocupante", async () => {
    dbMock.roomOccupancy.updateMany.mockResolvedValue({ count: 0 });
    expect(await RoomModel.touch(1, 10)).toBe(false);
  });

  it("idle=true também renova updatedAt (mantém idle=true só como informação)", async () => {
    dbMock.roomOccupancy.updateMany.mockResolvedValue({ count: 1 });
    expect(await RoomModel.touch(1, 10, { idle: true })).toBe(true);
    expect(dbMock.roomOccupancy.updateMany.mock.calls[0][0].data).toEqual({ updatedAt: expect.any(Date), idle: true });
  });

  it("idle=true retorna false quando nenhuma linha válida foi afetada", async () => {
    dbMock.roomOccupancy.updateMany.mockResolvedValue({ count: 0 });
    expect(await RoomModel.touch(1, 10, { idle: true })).toBe(false);
  });
});

describe("RoomModel.deleteStaleOccupancies", () => {
  it("retorna lista vazia quando não há expiradas", async () => {
    dbMock.$queryRaw.mockResolvedValue([]);
    expect(await RoomModel.deleteStaleOccupancies()).toEqual([]);
  });

  it("remove atomicamente (DELETE RETURNING) e mapeia as colunas snake_case", async () => {
    const at = new Date();
    dbMock.$queryRaw.mockResolvedValue([
      { id: 1, room_id: 5, operator_id: 9, operator_name: "Ana", claimed_at: at, updatedAt: at, idle: true },
    ]);

    const result = await RoomModel.deleteStaleOccupancies(1_000_000_000, TIMEOUT_MS);

    expect(dbMock.$queryRaw).toHaveBeenCalledTimes(1);
    expect(dbMock.roomOccupancy.findMany).not.toHaveBeenCalled();
    expect(dbMock.roomOccupancy.deleteMany).not.toHaveBeenCalled();
    const sql = (dbMock.$queryRaw.mock.calls[0][0] as string[]).join("?");
    expect(sql).toContain("DELETE FROM");
    expect(sql).toContain("RETURNING");
    // cutoff é o 1º parâmetro interpolado
    expect(dbMock.$queryRaw.mock.calls[0][1]).toEqual(new Date(1_000_000_000 - TIMEOUT_MS));
    expect(result).toEqual([
      { id: 1, roomId: 5, operatorId: 9, operatorName: "Ana", claimedAt: at, updatedAt: at, idle: true },
    ]);
  });

  it("usa o timeout das configurações quando não informado", async () => {
    dbMock.$queryRaw.mockResolvedValue([]);
    const now = 5_000_000;
    await RoomModel.deleteStaleOccupancies(now);
    expect(dbMock.$queryRaw.mock.calls[0][1]).toEqual(new Date(now - TIMEOUT_MS));
  });
});

describe("RoomModel.release / forceRelease / isOccupant", () => {
  it("release é idempotente e informa was_occupant", async () => {
    dbMock.roomOccupancy.deleteMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    expect(await RoomModel.release(1, 10)).toBe(true);
    expect(await RoomModel.release(1, 10)).toBe(false);
    expect(dbMock.roomOccupancy.deleteMany).toHaveBeenCalledWith({ where: { roomId: 1, operatorId: 10 } });
  });

  it("forceRelease de um operador retorna os removidos e registra lápide 'released'", async () => {
    dbMock.roomOccupancy.findMany.mockResolvedValue([{ id: 7, roomId: 1, operatorId: 10 }]);
    const removed = await RoomModel.forceRelease(1, 10);
    expect(dbMock.roomOccupancy.findMany).toHaveBeenCalledWith({ where: { roomId: 1, operatorId: 10 } });
    expect(dbMock.roomOccupancy.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [7] } } });
    expect(removed).toHaveLength(1);
    expect(getTombstone(1, 10)?.reason).toBe("released");
  });

  it("forceRelease de todos usa só roomId; sem ocupantes não deleta nem cria lápide", async () => {
    dbMock.roomOccupancy.findMany.mockResolvedValue([]);
    expect(await RoomModel.forceRelease(1)).toEqual([]);
    expect(dbMock.roomOccupancy.findMany).toHaveBeenCalledWith({ where: { roomId: 1 } });
    expect(dbMock.roomOccupancy.deleteMany).not.toHaveBeenCalled();
  });

  it("isOccupant respeita o TTL", async () => {
    dbMock.roomOccupancy.findUnique.mockResolvedValueOnce({ updatedAt: new Date() });
    expect(await RoomModel.isOccupant(1, 10)).toBe(true);
    dbMock.roomOccupancy.findUnique.mockResolvedValueOnce({ updatedAt: new Date(Date.now() - TIMEOUT_MS - 1) });
    expect(await RoomModel.isOccupant(1, 10)).toBe(false);
    dbMock.roomOccupancy.findUnique.mockResolvedValueOnce(null);
    expect(await RoomModel.isOccupant(1, 10)).toBe(false);
  });
});

describe("RoomModel.toggleActive", () => {
  it("retorna null quando a sala não existe", async () => {
    dbMock.room.findUnique.mockResolvedValue(null);
    expect(await RoomModel.toggleActive(1)).toBeNull();
  });

  it("desativar remove os ocupantes na mesma transação", async () => {
    dbMock.room.findUnique.mockResolvedValue(activeRoom());
    dbMock.room.update.mockResolvedValue(activeRoom({ isActive: false }));
    dbMock.roomOccupancy.findMany.mockResolvedValue([{ id: 1, operatorId: 10 }]);

    const result = await RoomModel.toggleActive(1);

    expect(dbMock.room.update).toHaveBeenCalledWith({ where: { id: 1 }, data: { isActive: false } });
    expect(dbMock.roomOccupancy.deleteMany).toHaveBeenCalledWith({ where: { roomId: 1 } });
    expect(result?.removed).toEqual([{ id: 1, operatorId: 10 }]);
    expect(dbMock.$queryRaw).toHaveBeenCalled(); // lock FOR UPDATE
  });

  it("ativar não mexe em ocupantes", async () => {
    dbMock.room.findUnique.mockResolvedValue(activeRoom({ isActive: false }));
    dbMock.room.update.mockResolvedValue(activeRoom({ isActive: true }));
    const result = await RoomModel.toggleActive(1);
    expect(result?.removed).toEqual([]);
    expect(dbMock.roomOccupancy.findMany).not.toHaveBeenCalled();
  });
});

describe("RoomModel.formatWithOccupants / getOccupancyState", () => {
  const room = (extra: any = {}) => ({
    id: 5, isActive: true, canFinalize: false, unitId: 2, roomType: "consult",
    maxCapacity: 3, maxOperators: 2, priorityAlternationCount: 0, ...extra,
  });

  it("calcula occupied_count, max efetivo/override e DTO de ocupantes", async () => {
    const now = new Date();
    const stale = new Date(now.getTime() - TIMEOUT_MS - 1_000);
    dbMock.roomOccupancy.findMany.mockResolvedValue([
      { id: 1, roomId: 5, operatorId: 10, operatorName: "Ana", claimedAt: now, updatedAt: now, idle: true },
      { id: 2, roomId: 5, operatorId: 11, operatorName: "Bia", claimedAt: now, updatedAt: stale, idle: false },
    ]);
    (isOperatorConnected as any).mockImplementation((id: number) => id === 10);

    const f = await RoomModel.formatWithOccupants(room());

    expect(f.occupants_active).toBe(1);
    expect(f.occupied_count).toBe(1);
    expect(f.max_operators).toBe(2);
    expect(f.max_operators_override).toBe(2);
    expect(f.operator_id).toBe(10);
    expect(f.operator_name).toBe("Ana");
    expect(f.is_occupied).toBe(0);
    expect(f.occupants[0]).toMatchObject({
      operator_id: 10, operator_name: "Ana", claimed_at: now, last_seen_at: now,
      idle: true, connected: true, online: true, active: true,
    });
    expect(f.occupants[1]).toMatchObject({ operator_id: 11, active: false, online: false, connected: false });
  });

  it("is_occupied=1 quando ativos >= máximo; override null usa o padrão global", async () => {
    dbMock.roomOccupancy.findMany.mockResolvedValue([
      { id: 1, roomId: 5, operatorId: 10, operatorName: "Ana", claimedAt: new Date(), updatedAt: new Date(), idle: false },
    ]);
    const f = await RoomModel.formatWithOccupants(room({ maxOperators: null }));
    expect(f.max_operators).toBe(1);
    expect(f.max_operators_override).toBeNull();
    expect(f.is_occupied).toBe(1);
  });

  it("sem ocupantes: nulos e zero", async () => {
    dbMock.roomOccupancy.findMany.mockResolvedValue([]);
    const f = await RoomModel.formatWithOccupants(room());
    expect(f.occupants_active).toBe(0);
    expect(f.operator_id).toBeNull();
    expect(f.operator_name).toBeNull();
    expect(f.is_occupied).toBe(0);
  });

  it("getOccupancyState retorna null para sala inexistente e o estado para existente", async () => {
    dbMock.room.findUnique.mockResolvedValueOnce(null);
    expect(await RoomModel.getOccupancyState(9)).toBeNull();

    dbMock.room.findUnique.mockResolvedValueOnce(room({ isActive: false }));
    dbMock.roomOccupancy.findMany.mockResolvedValue([]);
    expect(await RoomModel.getOccupancyState(5)).toMatchObject({
      is_active: false, max_operators: 2, max_operators_override: 2, occupied_count: 0, occupants: [],
    });
  });

  it("findUsingDefaultMax filtra salas com override null", async () => {
    dbMock.room.findMany.mockResolvedValue([]);
    await RoomModel.findUsingDefaultMax();
    expect(dbMock.room.findMany).toHaveBeenCalledWith({ where: { maxOperators: null } });
  });
});
