import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Simula o comportamento de `SELECT ... FOR UPDATE` com um banco em memória: o lock da sala só é
 * adquirido quando a transação executa `tx.$queryRaw` e é mantido até o fim da transação. Cada leitura/escrita
 * cede o event loop, então, SEM o lock antes das leituras, claims concorrentes passariam todos pela checagem
 * de limite. Isso valida o contrato de concorrência de `claim`/`toggleActive` (não apenas "chamou $queryRaw").
 */
type Occ = { id: number; roomId: number; operatorId: number; operatorName: string | null; updatedAt: Date; idle: boolean };

function createFakeDb(room: { id: number; isActive: boolean; maxOperators: number | null }) {
  const occs: Occ[] = [];
  let seq = 1;
  let locked = false;
  const waiters: Array<() => void> = [];
  const tick = () => new Promise<void>((r) => setImmediate(r));
  const acquire = async () => {
    while (locked) await new Promise<void>((r) => waiters.push(r));
    locked = true;
  };
  const release = () => {
    locked = false;
    waiters.shift()?.();
  };

  const makeTx = () => {
    let held = false;
    const tx: any = {
      $queryRaw: async () => {
        // advisory lock do operador + lock da sala: a transação só "entra" uma vez
        if (!held) {
          await acquire();
          held = true;
        }
        return [];
      },
      room: {
        findUnique: async () => { await tick(); return { ...room }; },
        update: async ({ data }: any) => { await tick(); Object.assign(room, data); return { ...room }; },
      },
      roomOccupancy: {
        findMany: async ({ where }: any) => { await tick(); return occs.filter((o) => o.roomId === where.roomId).map((o) => ({ ...o })); },
        create: async ({ data }: any) => {
          await tick();
          occs.push({ id: seq++, idle: false, updatedAt: new Date(), operatorName: null, ...data });
          return {};
        },
        update: async ({ where, data }: any) => {
          await tick();
          Object.assign(occs.find((o) => o.id === where.id)!, data);
          return {};
        },
        deleteMany: async ({ where }: any) => {
          await tick();
          const before = occs.length;
          for (let i = occs.length - 1; i >= 0; i--) {
            const o = occs[i];
            if ((where.roomId !== undefined && o.roomId === where.roomId) || where.id?.in?.includes(o.id)) occs.splice(i, 1);
          }
          return { count: before - occs.length };
        },
      },
      __release: () => { if (held) release(); },
    };
    return tx;
  };

  return {
    occs,
    room,
    $transaction: async (cb: (tx: any) => Promise<any>) => {
      const tx = makeTx();
      try {
        return await cb(tx);
      } finally {
        tx.__release();
      }
    },
  };
}

let fake: ReturnType<typeof createFakeDb>;

vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => fake }));
vi.mock("./realtime/websocket.ts", () => ({ isOperatorConnected: vi.fn(() => false) }));
vi.mock("../application/SettingsService.ts", () => ({
  SettingsService: {
    getOccupancyTimeoutMs: vi.fn(async () => 90_000),
    resolveMaxOperators: vi.fn(async (room: any) => room.maxOperators ?? 1),
  },
}));

const { RoomModel } = await import("./Room.ts");

beforeEach(() => {
  fake = createFakeDb({ id: 1, isActive: true, maxOperators: 2 });
});

describe("RoomModel.claim — concorrência no limite max_operators", () => {
  it("10 claims simultâneos com max=2: exatamente 2 ok, 8 full, nunca excede o limite", async () => {
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => RoomModel.claim(1, 100 + i, `Op ${i}`)));

    expect(results.filter((r) => r.status === "ok")).toHaveLength(2);
    expect(results.filter((r) => r.status === "full")).toHaveLength(8);
    expect(fake.occs).toHaveLength(2);
    expect(new Set(fake.occs.map((o) => o.operatorId)).size).toBe(2);
  });

  it("max=1: apenas um de vários operadores simultâneos ocupa a sala", async () => {
    fake = createFakeDb({ id: 1, isActive: true, maxOperators: 1 });
    const results = await Promise.all([RoomModel.claim(1, 1), RoomModel.claim(1, 2), RoomModel.claim(1, 3)]);
    expect(results.filter((r) => r.status === "ok")).toHaveLength(1);
    expect(fake.occs).toHaveLength(1);
  });

  it("o MESMO operador reivindicando em paralelo (duplo clique) não cria duplicata", async () => {
    const results = await Promise.all([RoomModel.claim(1, 7), RoomModel.claim(1, 7), RoomModel.claim(1, 7)]);
    expect(results.every((r) => r.status === "ok")).toBe(true);
    expect(fake.occs.filter((o) => o.operatorId === 7)).toHaveLength(1);
  });

  it("claim concorrente com ocupante expirado: a vaga expirada é reaproveitada uma única vez", async () => {
    fake = createFakeDb({ id: 1, isActive: true, maxOperators: 1 });
    fake.occs.push({ id: 99, roomId: 1, operatorId: 5, operatorName: null, idle: false, updatedAt: new Date(Date.now() - 200_000) });
    const results = await Promise.all([RoomModel.claim(1, 1), RoomModel.claim(1, 2)]);
    expect(results.filter((r) => r.status === "ok")).toHaveLength(1);
    expect(fake.occs).toHaveLength(1);
    expect(fake.occs.some((o) => o.operatorId === 5)).toBe(false);
  });

  it("claim concorrente com toggleActive(false): nunca sobra ocupante em sala inativa", async () => {
    const [claim1, toggle, claim2] = await Promise.all([
      RoomModel.claim(1, 1),
      RoomModel.toggleActive(1),
      RoomModel.claim(1, 2),
    ]);
    expect(toggle?.room.isActive).toBe(false);
    // Qualquer claim serializado DEPOIS do toggle deve ter sido recusado; os anteriores foram removidos pelo toggle.
    expect(fake.room.isActive).toBe(false);
    expect(fake.occs).toHaveLength(0);
    for (const r of [claim1, claim2]) expect(["ok", "inactive"]).toContain(r.status);
  });
});
