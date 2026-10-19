import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createPrismaMock } from "../test/prismaMock.ts";

const dbMock = createPrismaMock();
vi.mock("../lib/prisma.ts", () => ({ db: () => dbMock }));
vi.mock("../lib/websocket.ts", () => ({ isOperatorConnected: vi.fn(() => false) }));
vi.mock("../services/SettingsService.ts", () => ({
  SettingsService: {
    getOccupancyTimeoutMs: vi.fn(async () => 90_000),
    resolveMaxOperators: vi.fn(async (room: any) => room.maxOperators ?? 1),
  },
}));

const { RoomModel } = await import("./Room.ts");

const schema = readFileSync(resolve(process.cwd(), "prisma/schema.prisma"), "utf8");
const migrations = readFileSync(
  resolve(process.cwd(), "prisma/migrations/20261019000001_occupancy_settings/migration.sql"),
  "utf8",
);

/** Colunas reais do model RoomOccupancy (respeitando @map) + nome da tabela. */
function occupancyColumns() {
  const block = schema.match(/model RoomOccupancy \{([\s\S]*?)\n\}/)![1];
  const cols = new Map<string, { column: string; updatedAtDirective: boolean }>();
  for (const line of block.split("\n")) {
    const m = line.trim().match(/^(\w+)\s+([\w?]+)\s*(.*)$/);
    if (!m || line.trim().startsWith("@@") || line.trim().startsWith("//")) continue;
    const map = m[3].match(/@map\("([^"]+)"\)/);
    cols.set(m[1], { column: map ? map[1] : m[1], updatedAtDirective: /@updatedAt/.test(m[3]) });
  }
  const table = block.match(/@@map\("([^"]+)"\)/)![1];
  return { cols, table };
}

const sqlOf = (call: unknown[]) => (call[0] as string[]).join("?");

beforeEach(() => {
  vi.clearAllMocks();
});

describe("SQL cru de Room.ts conforme o schema Prisma real", () => {
  it("o schema mapeia updatedAt SEM @map (coluna \"updatedAt\") e com @updatedAt (renovação automática do Prisma)", () => {
    const { cols } = occupancyColumns();
    expect(cols.get("updatedAt")).toEqual({ column: "updatedAt", updatedAtDirective: true });
    expect(cols.get("roomId")?.column).toBe("room_id");
    expect(cols.get("operatorId")?.column).toBe("operator_id");
    expect(cols.get("operatorName")?.column).toBe("operator_name");
    expect(cols.get("claimedAt")?.column).toBe("claimed_at");
    expect(cols.get("idle")?.column).toBe("idle");
  });

  it("a coluna idle existe em migration SQL (db push e migrate coerentes)", () => {
    expect(migrations).toMatch(/ALTER TABLE "room_occupancies" ADD COLUMN IF NOT EXISTS "idle" BOOLEAN NOT NULL DEFAULT false/);
  });

  it("touch idle:true: UPDATE só de \"idle\", com filtro de TTL e SEM tocar em \"updatedAt\" no SET", async () => {
    dbMock.$executeRaw.mockResolvedValue(1);
    const { table, cols } = occupancyColumns();

    await RoomModel.touch(3, 11, { idle: true, timeoutMs: 60_000 });

    const call = dbMock.$executeRaw.mock.calls[0];
    const sql = sqlOf(call);
    const set = sql.match(/SET([\s\S]*?)WHERE/i)![1];
    expect(sql).toContain(`UPDATE "${table}"`);
    expect(set).toMatch(/"idle"\s*=\s*true/);
    expect(set).not.toMatch(/updatedAt/i); // não renova o heartbeat ativo
    expect(set.split(",")).toHaveLength(1);
    expect(sql).toContain(`"${cols.get("roomId")!.column}"`);
    expect(sql).toContain(`"${cols.get("operatorId")!.column}"`);
    expect(sql).toMatch(/"updatedAt"\s*>/); // só afeta ocupação ainda válida
    // parâmetros em ordem: roomId, operatorId, cutoff
    expect(call[1]).toBe(3);
    expect(call[2]).toBe(11);
    const cutoff = call[3] as Date;
    expect(cutoff).toBeInstanceOf(Date);
    expect(Date.now() - cutoff.getTime()).toBeGreaterThanOrEqual(59_000);
    expect(Date.now() - cutoff.getTime()).toBeLessThan(61_000);
  });

  it("touch ativo usa updateMany com updatedAt EXPLÍCITO (não depende de efeito colateral) e idle=false", async () => {
    dbMock.roomOccupancy.updateMany.mockResolvedValue({ count: 1 });
    await RoomModel.touch(3, 11, { timeoutMs: 60_000 });
    const arg = dbMock.roomOccupancy.updateMany.mock.calls[0][0];
    expect(arg.data.updatedAt).toBeInstanceOf(Date);
    expect(arg.data.idle).toBe(false);
    expect(dbMock.$executeRaw).not.toHaveBeenCalled();
  });

  it("deleteStaleOccupancies: DELETE com cutoff estrito (<) e RETURNING de todas as colunas mapeadas", async () => {
    dbMock.$queryRaw.mockResolvedValue([]);
    const { table, cols } = occupancyColumns();

    await RoomModel.deleteStaleOccupancies(10_000_000, 90_000);

    const sql = sqlOf(dbMock.$queryRaw.mock.calls[0]);
    expect(sql).toContain(`DELETE FROM "${table}"`);
    expect(sql).toMatch(/"updatedAt"\s*</);
    const returning = sql.split("RETURNING")[1];
    for (const k of ["id", "roomId", "operatorId", "operatorName", "claimedAt", "updatedAt", "idle"]) {
      expect(returning).toContain(`"${cols.get(k)!.column}"`);
    }
  });

  it("fronteira TTL coerente: o que o sweeper remove (< cutoff) é exatamente o que touch/isOccupant não aceitam", async () => {
    const now = 20_000_000;
    const ttl = 90_000;
    dbMock.$queryRaw.mockResolvedValue([]);
    await RoomModel.deleteStaleOccupancies(now, ttl);
    const sweepCutoff = dbMock.$queryRaw.mock.calls[0][1] as Date;

    dbMock.roomOccupancy.updateMany.mockResolvedValue({ count: 0 });
    vi.useFakeTimers();
    vi.setSystemTime(now);
    await RoomModel.touch(1, 1, { timeoutMs: ttl });
    vi.useRealTimers();
    const touchCutoff = dbMock.roomOccupancy.updateMany.mock.calls[0][0].where.updatedAt.gt as Date;

    // mesmo cutoff: sweeper remove updatedAt < cutoff; touch só renova updatedAt > cutoff (sem janela de sobreposição)
    expect(touchCutoff.getTime()).toBe(sweepCutoff.getTime());
  });
});
