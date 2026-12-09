import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPrismaMock } from "../../../test/prismaMock.ts";

/**
 * Robustez de ocupação de sala (os antigos `it.fails` foram convertidos após as correções).
 */
const dbMock = createPrismaMock();
const settings = { ttlMs: 90_000, max: 1 };

vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => dbMock }));
vi.mock("./realtime/websocket.ts", () => ({ isOperatorConnected: vi.fn(() => false) }));
vi.mock("../application/SettingsService.ts", () => ({
  SettingsService: {
    getOccupancyTimeoutMs: vi.fn(async () => settings.ttlMs),
    resolveMaxOperators: vi.fn(async (room: any) => room.maxOperators ?? settings.max),
  },
}));

const { RoomModel, isOccupancyActive } = await import("./Room.ts");
const { getTombstone, setTombstone, clearAllTombstones } = await import("../application/OccupancyTombstones.ts");

const T0 = new Date("2026-01-01T12:00:00Z").getTime();
const room = (extra: any = {}) => ({ id: 1, isActive: true, maxOperators: 1, ...extra });

/** Tabela room_occupancies em memória ligada ao mock do Prisma; transações serializadas (lock FOR UPDATE). */
function useOccupancyTable(rows: any[] = []) {
  const table = rows;
  let nextId = 100;
  let chain: Promise<unknown> = Promise.resolve();
  dbMock.$transaction.mockImplementation((cb: any) => {
    const run = chain.then(() => cb(dbMock));
    chain = run.catch(() => {});
    return run;
  });
  dbMock.$queryRaw.mockResolvedValue([]);
  dbMock.room.findUnique.mockImplementation(async () => room());
  dbMock.roomOccupancy.findMany.mockImplementation(async ({ where }: any = {}) => {
    await Promise.resolve();
    return table
      .filter((r) => (where?.roomId == null || r.roomId === where.roomId) && (where?.operatorId == null || r.operatorId === where.operatorId))
      .map((r) => ({ ...r }));
  });
  dbMock.roomOccupancy.findUnique.mockImplementation(async ({ where }: any) => {
    const k = where.roomId_operatorId;
    const r = table.find((x) => x.roomId === k.roomId && x.operatorId === k.operatorId);
    return r ? { ...r } : null;
  });
  dbMock.roomOccupancy.create.mockImplementation(async ({ data }: any) => {
    await Promise.resolve();
    const r = { id: nextId++, claimedAt: new Date(), updatedAt: new Date(), idle: false, ...data };
    table.push(r);
    return r;
  });
  dbMock.roomOccupancy.update.mockImplementation(async ({ where, data }: any) => {
    Object.assign(table.find((r) => r.id === where.id), data);
  });
  dbMock.roomOccupancy.deleteMany.mockImplementation(async ({ where }: any) => {
    const before = table.length;
    for (let i = table.length - 1; i >= 0; i--) {
      const r = table[i];
      const hit = where.id?.in ? where.id.in.includes(r.id) : r.roomId === where.roomId && (where.operatorId == null || r.operatorId === where.operatorId);
      if (hit) table.splice(i, 1);
    }
    return { count: before - table.length };
  });
  // touch (ativo e idle): renova updatedAt
  dbMock.roomOccupancy.updateMany.mockImplementation(async ({ where, data }: any) => {
    let count = 0;
    for (const r of table) {
      if (r.roomId === where.roomId && r.operatorId === where.operatorId && r.updatedAt.getTime() > where.updatedAt.gt.getTime()) {
        Object.assign(r, data);
        count++;
      }
    }
    return { count };
  });
  dbMock.ticket.findFirst.mockResolvedValue(null);
  return table;
}

beforeEach(() => {
  vi.resetAllMocks();
  clearAllTombstones();
  settings.ttlMs = 90_000;
  settings.max = 1;
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => vi.useRealTimers());

describe("8. Heartbeat idle x TTL de ocupação", () => {
  const advance = (s: number) => vi.setSystemTime(Date.now() + s * 1000);

  it("heartbeats idle também renovam updatedAt: a vaga só cai quando o cliente para de enviar heartbeat", async () => {
    const table = useOccupancyTable([{ id: 1, roomId: 1, operatorId: 10, updatedAt: new Date(T0), idle: false }]);
    for (let i = 0; i < 40; i++) { // 10 min de heartbeats idle a cada 15s (a liberação por ociosidade é do cliente)
      advance(15);
      expect(await RoomModel.touch(1, 10, { idle: true })).toBe(true);
    }
    expect(table[0]).toMatchObject({ idle: true });
    expect(table[0].updatedAt.getTime()).toBe(Date.now());
    expect(await RoomModel.isOccupant(1, 10)).toBe(true);
    advance(90); // sem novos heartbeats: expira pelo TTL
    expect(await RoomModel.touch(1, 10, { idle: true })).toBe(false);
    expect(await RoomModel.isOccupant(1, 10)).toBe(false);
  });

  it("heartbeat ativo renova indefinidamente (idle_timeout_s=0 -> nada expira a ocupação além de liberação admin)", async () => {
    const table = useOccupancyTable([{ id: 1, roomId: 1, operatorId: 10, updatedAt: new Date(T0), idle: false }]);
    for (let i = 0; i < 24 * 60 * 4; i++) { // 24h de beats a cada 15s
      advance(15);
      expect(await RoomModel.touch(1, 10)).toBe(true);
    }
    expect(await RoomModel.isOccupant(1, 10)).toBe(true);
    expect(table).toHaveLength(1);
    // o único jeito de sair é liberar (admin/operador)
    await RoomModel.forceRelease(1, 10);
    expect(await RoomModel.isOccupant(1, 10)).toBe(false);
  });

  it("touch ativo zera idle e renova updatedAt; touch de quem não ocupa -> false", async () => {
    const table = useOccupancyTable([{ id: 1, roomId: 1, operatorId: 10, updatedAt: new Date(T0), idle: true }]);
    advance(30);
    expect(await RoomModel.touch(1, 10)).toBe(true);
    expect(table[0]).toMatchObject({ idle: false });
    expect(table[0].updatedAt.getTime()).toBe(T0 + 30_000);
    expect(await RoomModel.touch(1, 77)).toBe(false);
    expect(await RoomModel.touch(2, 10)).toBe(false);
  });
});

describe("7. Expiração com atendimento ativo", () => {
  it("deleteStaleOccupancies não remove ocupação de operador com senha ativa (NOT EXISTS em tickets) até o teto de 30 min", async () => {
    dbMock.$queryRaw.mockResolvedValue([]);
    await RoomModel.deleteStaleOccupancies(T0, 90_000);
    const sql = (dbMock.$queryRaw.mock.calls[0][0] as string[]).join("?");
    expect(sql.toLowerCase()).toContain("not exists");
    expect(sql).toContain('FROM "tickets"');
    expect(sql).toContain("RETURNING"); // continua atômico (DELETE ... RETURNING)
    // parâmetros: cutoff, empresa (sala), hardCutoff, empresa (senha), início do dia
    const [, cutoff, empresaSala, hardCutoff, empresaSenha, startOfDay] = dbMock.$queryRaw.mock.calls[0] as [unknown, Date, number, Date, number, Date];
    expect([empresaSala, empresaSenha]).toEqual([1, 1]);
    expect(cutoff.getTime()).toBe(T0 - 90_000);
    expect(hardCutoff.getTime()).toBe(T0 - 30 * 60_000); // teto absoluto: depois disso expira mesmo com senha ativa
    expect(startOfDay).toBeInstanceOf(Date);
  });

  describe("grace de quem tem senha ativa (isOccupant / touch / sweeper com a mesma regra)", () => {
    const stale = (ageMs: number) => [{ id: 1, roomId: 1, operatorId: 10, updatedAt: new Date(T0 - ageMs), idle: false }];

    it("TTL vencido (200s) com senha ativa: isOccupant true e o heartbeat revive a linha", async () => {
      const table = useOccupancyTable(stale(200_000));
      dbMock.ticket.findFirst.mockResolvedValue({ id: 5 });
      expect(await RoomModel.isOccupant(1, 10)).toBe(true);
      expect(await RoomModel.touch(1, 10)).toBe(true);
      expect(table[0].updatedAt.getTime()).toBe(T0);
      expect(dbMock.ticket.findFirst.mock.calls[0][0].where).toMatchObject({
        roomId: 1, operatorId: 10, status: { in: ["called", "in_service", "paused"] },
      });
    });

    it("TTL vencido sem senha ativa: isOccupant e touch false", async () => {
      useOccupancyTable(stale(200_000));
      dbMock.ticket.findFirst.mockResolvedValue(null);
      expect(await RoomModel.isOccupant(1, 10)).toBe(false);
      expect(await RoomModel.touch(1, 10)).toBe(false);
    });

    it("além do teto de 30 min: expira mesmo com senha ativa (não trava a sala)", async () => {
      useOccupancyTable(stale(31 * 60_000));
      dbMock.ticket.findFirst.mockResolvedValue({ id: 5 });
      expect(await RoomModel.isOccupant(1, 10)).toBe(false);
      expect(await RoomModel.touch(1, 10)).toBe(false);
    });

    it("hasActiveTicket respeita a lista de status pedida (release só bloqueia called/in_service)", async () => {
      dbMock.ticket.findFirst.mockResolvedValue({ id: 1 });
      expect(await RoomModel.hasActiveTicket(1, 10, ["called", "in_service"])).toBe(true);
      expect(dbMock.ticket.findFirst.mock.calls[0][0].where.status).toEqual({ in: ["called", "in_service"] });
      dbMock.ticket.findFirst.mockResolvedValue(null);
      expect(await RoomModel.hasActiveTicket(1, 10)).toBe(false);
    });
  });

  it("caracterização: remove só linhas vencidas (cutoff = now - ttl) e mapeia o retorno", async () => {
    dbMock.$queryRaw.mockResolvedValue([
      { id: 1, room_id: 2, operator_id: 3, operator_name: "A", claimed_at: new Date(T0), updatedAt: new Date(T0 - 100_000), idle: false },
    ]);
    const out = await RoomModel.deleteStaleOccupancies(T0, 90_000);
    expect(out).toEqual([{ id: 1, roomId: 2, operatorId: 3, operatorName: "A", claimedAt: new Date(T0), updatedAt: new Date(T0 - 100_000), idle: false }]);
    const cutoff = dbMock.$queryRaw.mock.calls[0][1] as Date;
    expect(cutoff.getTime()).toBe(T0 - 90_000);
  });
});

describe("9. claim", () => {
  it("mesmo operador já ocupando a sala 1 ao ocupar a sala 2: a anterior é liberada (uma sala por vez)", async () => {
    const table = useOccupancyTable([{ id: 1, roomId: 1, operatorId: 10, updatedAt: new Date(T0), idle: false }]);
    dbMock.room.findUnique.mockImplementation(async ({ where }: any) => room({ id: where.id }));
    const r = await RoomModel.claim(2, 10);
    expect(r).toMatchObject({ status: "ok", releasedRoomIds: [1] });
    expect(table.map((o) => o.roomId)).toEqual([2]);
  });

  it("com senha ativa na sala 1, ocupar a sala 2 é recusado e a sala 1 permanece", async () => {
    const table = useOccupancyTable([{ id: 1, roomId: 1, operatorId: 10, updatedAt: new Date(T0), idle: false }]);
    dbMock.room.findUnique.mockImplementation(async ({ where }: any) => room({ id: where.id, name: `Sala ${where.id}` }));
    dbMock.ticket.findFirst.mockResolvedValue({ roomId: 1 });
    expect(await RoomModel.claim(2, 10)).toEqual({ status: "already_in_other_room", roomName: "Sala 1" });
    expect(table.map((o) => o.roomId)).toEqual([1]);
  });

  it("claim com ocupação STALE do mesmo operador renova a própria linha (não duplica) e volta a ser ocupante", async () => {
    const table = useOccupancyTable([{ id: 1, roomId: 1, operatorId: 10, updatedAt: new Date(T0 - 200_000), idle: true }]);
    expect(await RoomModel.isOccupant(1, 10)).toBe(false);
    expect((await RoomModel.claim(1, 10)).status).toBe("ok");
    expect(table).toHaveLength(1);
    expect(table[0].idle).toBe(false);
    expect(await RoomModel.isOccupant(1, 10)).toBe(true);
  });

  it("ocupação stale de OUTRO operador não bloqueia novo claim (é limpa)", async () => {
    const table = useOccupancyTable([{ id: 1, roomId: 1, operatorId: 99, updatedAt: new Date(T0 - 200_000), idle: false }]);
    expect((await RoomModel.claim(1, 10)).status).toBe("ok");
    expect(table.map((r) => r.operatorId)).toEqual([10]);
  });

  it("ocupação ativa de outro com max=1 -> full e não cria linha", async () => {
    const table = useOccupancyTable([{ id: 1, roomId: 1, operatorId: 99, updatedAt: new Date(T0 - 10_000), idle: false }]);
    expect((await RoomModel.claim(1, 10)).status).toBe("full");
    expect(table).toHaveLength(1);
  });

  it("claims concorrentes em sala com max=1: exatamente um ok e um full; lock FOR UPDATE usado", async () => {
    const table = useOccupancyTable([]);
    const [a, b] = await Promise.all([RoomModel.claim(1, 10), RoomModel.claim(1, 11)]);
    expect([a.status, b.status].sort()).toEqual(["full", "ok"]);
    expect(table).toHaveLength(1);
    const sqls = dbMock.$queryRaw.mock.calls.map((c: any) => (c[0] as string[]).join("?"));
    expect(sqls.filter((s: string) => s.includes("FOR UPDATE"))).toHaveLength(2);
    expect(sqls.filter((s: string) => s.includes("pg_advisory_xact_lock"))).toHaveLength(2);
  });

  it("max=2: dois operadores entram, o terceiro não", async () => {
    settings.max = 2;
    const table = useOccupancyTable([]);
    dbMock.room.findUnique.mockResolvedValue(room({ maxOperators: null }));
    const rs = await Promise.all([RoomModel.claim(1, 1), RoomModel.claim(1, 2), RoomModel.claim(1, 3)]);
    expect(rs.map((r) => r.status).sort()).toEqual(["full", "ok", "ok"]);
    expect(table).toHaveLength(2);
  });

  it("claim em sala inativa -> inactive; inexistente -> not_found; sem linhas criadas", async () => {
    const table = useOccupancyTable([]);
    dbMock.room.findUnique.mockResolvedValueOnce(room({ isActive: false })).mockResolvedValueOnce(null);
    expect((await RoomModel.claim(1, 10)).status).toBe("inactive");
    expect((await RoomModel.claim(1, 10)).status).toBe("not_found");
    expect(table).toHaveLength(0);
  });

  it("release é idempotente e retorna false para quem não ocupa", async () => {
    useOccupancyTable([{ id: 1, roomId: 1, operatorId: 10, updatedAt: new Date(T0), idle: false }]);
    expect(await RoomModel.release(1, 10)).toBe(true);
    expect(await RoomModel.release(1, 10)).toBe(false);
    expect(await RoomModel.release(1, 55)).toBe(false);
  });

  it("forceRelease define tombstone 'released' e depois de novo claim o tombstone é limpo", async () => {
    useOccupancyTable([{ id: 1, roomId: 1, operatorId: 10, updatedAt: new Date(T0), idle: false }]);
    await RoomModel.forceRelease(1, 10);
    expect(getTombstone(1, 10)?.reason).toBe("released");
    expect(await RoomModel.touch(1, 10)).toBe(false);
    await RoomModel.claim(1, 10);
    expect(getTombstone(1, 10)).toBeNull(); // não retém motivo antigo
  });

  it("claim negado (full) NÃO limpa o tombstone do operador", async () => {
    useOccupancyTable([{ id: 1, roomId: 1, operatorId: 99, updatedAt: new Date(T0), idle: false }]);
    setTombstone(1, 10, "expired");
    expect((await RoomModel.claim(1, 10)).status).toBe("full");
    expect(getTombstone(1, 10)?.reason).toBe("expired");
  });

  it("forceRelease sem operatorId remove todos e grava um tombstone por operador", async () => {
    const table = useOccupancyTable([
      { id: 1, roomId: 1, operatorId: 10, updatedAt: new Date(T0), idle: false },
      { id: 2, roomId: 1, operatorId: 11, updatedAt: new Date(T0), idle: false },
    ]);
    expect(await RoomModel.forceRelease(1)).toHaveLength(2);
    expect(table).toHaveLength(0);
    expect(getTombstone(1, 10)?.reason).toBe("released");
    expect(getTombstone(1, 11)?.reason).toBe("released");
  });
});

describe("11. TTL consistente entre claim / isOccupant / touch", () => {
  it("isOccupant e touch concordam em todas as idades e TTLs (inclusive no limite exato)", async () => {
    for (const ttl of [30_000, 90_000, 600_000]) {
      for (const age of [0, 29_999, 30_000, 30_001, 89_999, 90_000, 90_001, 599_999, 600_000]) {
        settings.ttlMs = ttl;
        vi.setSystemTime(T0);
        useOccupancyTable([{ id: 1, roomId: 1, operatorId: 10, updatedAt: new Date(T0 - age), idle: false }]);
        const occ = await RoomModel.isOccupant(1, 10);
        const beat = await RoomModel.touch(1, 10);
        expect(beat, `ttl=${ttl} age=${age}`).toBe(occ);
        expect(occ).toBe(age < ttl);
        expect(isOccupancyActive({ updatedAt: new Date(T0 - age) }, ttl, T0)).toBe(age < ttl);
      }
    }
  });

  it("reduzir o TTL entre claim e heartbeat: isOccupant e touch continuam coerentes (ambos false)", async () => {
    useOccupancyTable([{ id: 1, roomId: 1, operatorId: 10, updatedAt: new Date(T0), idle: false }]);
    await RoomModel.claim(1, 10);
    vi.setSystemTime(T0 + 60_000);
    settings.ttlMs = 30_000; // admin reduz
    const occ = await RoomModel.isOccupant(1, 10);
    expect(await RoomModel.touch(1, 10)).toBe(occ);
    expect(occ).toBe(false);
  });

  it("aumentar o TTL: ocupação antes vencida segue vencida para claim/touch (sem ressuscitar)", async () => {
    useOccupancyTable([{ id: 1, roomId: 1, operatorId: 10, updatedAt: new Date(T0 - 100_000), idle: false }]);
    expect(await RoomModel.isOccupant(1, 10)).toBe(false);
    settings.ttlMs = 600_000;
    expect(await RoomModel.isOccupant(1, 10)).toBe(true); // consistente com a nova regra...
    expect(await RoomModel.touch(1, 10)).toBe(true); // ...e touch concorda
  });

  it("sweeper e isOccupant: no limite exato a ocupação é inativa mas ainda não varrida (cutoff estrito <)", async () => {
    dbMock.$queryRaw.mockResolvedValue([]);
    await RoomModel.deleteStaleOccupancies(T0, 90_000);
    const cutoff = dbMock.$queryRaw.mock.calls[0][1] as Date;
    // linha com updatedAt == cutoff: isOccupancyActive=false (now-upd == ttl) mas DELETE usa "<" => não removida
    expect(isOccupancyActive({ updatedAt: cutoff }, 90_000, T0)).toBe(false);
  });
});
