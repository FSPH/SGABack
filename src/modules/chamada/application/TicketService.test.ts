import { describe, it, expect, vi, beforeEach } from "vitest";

const recorder = { record: vi.fn(async () => {}) };
const broadcastUpdate = vi.fn(async () => {});
vi.mock("./TicketEventRecorder.ts", () => ({ TicketEventRecorder: recorder }));
vi.mock("../infra/realtime/websocket", () => ({ broadcastUpdate }));

/**
 * Banco simulado com advisory lock real (por chave) liberado no fim da transação, e leitura/escrita de tickets
 * que cede o event loop entre o count e o insert: sem o lock, duas criações simultâneas leem o mesmo count.
 */
function fakeDb() {
  const tickets: any[] = [];
  const held = new Map<string, Promise<void>>();
  const makeTx = (releases: Array<() => void>) => {
    const tx: any = {
      service: { findUnique: vi.fn(async () => ({ prefix: "D", name: "Doação" })) },
      workflow: { findFirst: vi.fn(async () => null) },
      priorityType: { createMany: vi.fn(async () => ({ count: 0 })) },
      $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const key = values.join(":");
        while (held.has(key)) await held.get(key);
        let release!: () => void;
        held.set(key, new Promise<void>((r) => (release = r)));
        releases.push(() => {
          held.delete(key);
          release();
        });
        return 0;
      }),
      ticket: {
        count: vi.fn(async () => {
          const n = tickets.length;
          await new Promise((r) => setTimeout(r, 5));
          return n;
        }),
        create: vi.fn(async ({ data }: any) => {
          await new Promise((r) => setTimeout(r, 1));
          const t = { id: tickets.length + 1, createdAt: new Date(), ...data };
          tickets.push(t);
          return t;
        }),
      },
    };
    return tx;
  };
  const db: any = {
    $transaction: vi.fn(async (cb: (tx: any) => Promise<any>) => {
      const releases: Array<() => void> = [];
      try {
        return await cb(makeTx(releases));
      } finally {
        releases.forEach((r) => r());
      }
    }),
  };
  return { db, tickets, makeTx };
}

let state: ReturnType<typeof fakeDb>;
vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => state.db }));

const { createTicket, TicketServiceNotFoundError } = await import("./TicketService.ts");
const base = { serviceId: 1, unitId: 1, isPriority: false, priorityType: null };

beforeEach(() => {
  vi.clearAllMocks();
  state = fakeDb();
});

describe("TicketService.createTicket", () => {
  it("duas criações simultâneas recebem números distintos e sequenciais (advisory lock por serviço+dia)", async () => {
    const results = await Promise.all([createTicket(base), createTicket(base), createTicket({ ...base, isPriority: true, priorityType: "scheduled" })]);
    const numbers = results.map((r) => r.ticketNumber).sort();
    expect(new Set(numbers).size).toBe(3);
    expect(numbers).toEqual(["D001", "D002", "D003P"]);
  });

  it("serviços diferentes não se bloqueiam (chave inclui o serviço)", async () => {
    const [a, b] = await Promise.all([createTicket(base), createTicket({ ...base, serviceId: 2 })]);
    expect([a.ticketNumber, b.ticketNumber]).toEqual(["D001", "D001"]);
  });

  it("com tx do chamador não abre transação própria e usa o mesmo tx", async () => {
    const tx = state.makeTx([]);
    await createTicket(base, tx);
    expect(state.db.$transaction).not.toHaveBeenCalled();
    expect(tx.ticket.create).toHaveBeenCalledTimes(1);
  });

  it("serviço inexistente lança TicketServiceNotFoundError e não cria nada", async () => {
    const tx = state.makeTx([]);
    tx.service.findUnique.mockResolvedValue(null);
    await expect(createTicket(base, tx)).rejects.toBeInstanceOf(TicketServiceNotFoundError);
    expect(tx.ticket.create).not.toHaveBeenCalled();
  });

  it("efeitos externos só no afterCommit; afterCommit nunca lança", async () => {
    const r = await createTicket({ ...base, customerName: "Maria Silva" });
    expect(recorder.record).not.toHaveBeenCalled();
    expect(broadcastUpdate).not.toHaveBeenCalled();
    recorder.record.mockRejectedValueOnce(new Error("x"));
    broadcastUpdate.mockRejectedValueOnce(new Error("y"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(r.afterCommit()).resolves.toBeUndefined();
    expect(recorder.record).toHaveBeenCalledWith({ ticketId: r.ticket.id, eventType: "created", toStatus: "waiting", step: null });
    expect(broadcastUpdate).toHaveBeenCalledWith(null, { type: "ticket_created", ticket: r.ticket });
    expect(JSON.stringify(recorder.record.mock.calls)).not.toContain("Maria");
  });
});
