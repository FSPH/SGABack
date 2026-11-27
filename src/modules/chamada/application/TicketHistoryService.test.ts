import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPrismaMock } from "../../../test/prismaMock.ts";

const dbMock = createPrismaMock();
vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => dbMock }));

const { TicketHistoryService } = await import("./TicketHistoryService.ts");

const T0 = new Date("2026-10-19T13:00:00Z").getTime();
const at = (min: number) => new Date(T0 + min * 60_000);
const ev = (id: number, ticketId: number, eventType: string, min: number, over: Record<string, unknown> = {}) => ({
  id: BigInt(id), ticketId, eventType, occurredAt: at(min), roomId: null, operatorId: null,
  fromStatus: null, toStatus: null, step: 1, reason: null, ...over,
});
const row = (id: number, over: Record<string, unknown> = {}) => ({
  id, status: "finished", workflowId: null, createdAt: at(0), calledAt: at(4), startedAt: at(5), finishedAt: at(15), operatorId: 6, ...over,
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("TicketHistoryService.summaries", () => {
  it("lista vazia: nada e consultado", async () => {
    const out = await TicketHistoryService.summaries([]);
    expect(out.size).toBe(0);
    expect(dbMock.ticketEvent.findMany).not.toHaveBeenCalled();
    expect(dbMock.operatorDirectory.findMany).not.toHaveBeenCalled();
  });

  it("sem N+1: 50 senhas => 1 query de eventos e 1 de nomes (ids deduplicados), nenhuma de etapa/sala", async () => {
    const tickets = Array.from({ length: 50 }, (_, i) => row(i + 1, { operatorId: (i % 3) + 1 }));
    const events = tickets.flatMap((t) => [
      ev(t.id * 10, t.id, "created", 0),
      ev(t.id * 10 + 1, t.id, "called", 2, { operatorId: (t.id % 5) + 1 }),
    ]);
    dbMock.ticketEvent.findMany.mockResolvedValue(events);
    dbMock.operatorDirectory.findMany.mockResolvedValue([]);

    const out = await TicketHistoryService.summaries(tickets);

    expect(out.size).toBe(50);
    expect(dbMock.ticketEvent.findMany).toHaveBeenCalledTimes(1);
    expect(dbMock.ticketEvent.findMany.mock.calls[0][0].where.ticketId.in).toHaveLength(50);
    expect(dbMock.operatorDirectory.findMany).toHaveBeenCalledTimes(1);
    const ids = dbMock.operatorDirectory.findMany.mock.calls[0][0].where.operatorId.in as number[];
    expect([...ids].sort()).toEqual([1, 2, 3, 4, 5]);
    expect(dbMock.workflowStep.findMany).not.toHaveBeenCalled();
    expect(dbMock.room.findMany).not.toHaveBeenCalled();
  });

  it("nao mistura eventos entre senhas e converte id bigint", async () => {
    dbMock.ticketEvent.findMany.mockResolvedValue([
      ev(1, 1, "created", 0), ev(2, 1, "called", 3, { operatorId: 7 }), ev(3, 1, "started", 4, { operatorId: 7 }), ev(4, 1, "finished", 9, { operatorId: 7 }),
      ev(5, 2, "created", 0), ev(6, 2, "called", 10, { operatorId: 8 }), ev(7, 2, "absent", 12, { operatorId: 8 }),
    ]);
    dbMock.operatorDirectory.findMany.mockResolvedValue([{ operatorId: 7, name: "Ana" }, { operatorId: 8, name: "Bia" }]);
    const out = await TicketHistoryService.summaries([row(1), row(2), row(3)]);
    expect(out.get(1)).toMatchObject({ source: "events", total_wait_min: 3, total_service_min: 5, finished_by: { id: 7, name: "Ana" } });
    expect(out.get(2)).toMatchObject({ source: "events", total_wait_min: 10, started_by: null, finished_by: { id: 8, name: "Bia" } });
    expect(out.get(3)).toMatchObject({ source: "legacy" });
  });

  it("falha na leitura de eventos: todas legacy, aviso sem mensagem do erro e nunca lanca", async () => {
    dbMock.ticketEvent.findMany.mockRejectedValue(new Error("segredo Maria"));
    dbMock.operatorDirectory.findMany.mockResolvedValue([{ operatorId: 6, name: "Ana" }]);
    const out = await TicketHistoryService.summaries([row(1), row(2)]);
    expect([...out.values()].every((s) => s.source === "legacy")).toBe(true);
    expect(out.get(1)?.started_by).toEqual({ id: 6, name: "Ana" });
    expect(String((console.warn as any).mock.calls[0][0])).not.toContain("Maria");
  });

  it("diretorio indisponivel: nome fallback 'Operador #id' (nao quebra)", async () => {
    dbMock.ticketEvent.findMany.mockResolvedValue([]);
    dbMock.operatorDirectory.findMany.mockRejectedValue(new Error("down"));
    const out = await TicketHistoryService.summaries([row(1)]);
    expect(out.get(1)?.finished_by).toEqual({ id: 6, name: "Operador #6" });
  });

  it("agrupa eventos por senha preservando a ordem de leitura (push, sem copiar a lista)", async () => {
    const events = Array.from({ length: 2000 }, (_, i) => ev(i + 1, 1, i === 0 ? "created" : "recalled", i === 0 ? 0 : 1, { operatorId: 1 }));
    dbMock.ticketEvent.findMany.mockResolvedValue(events);
    dbMock.operatorDirectory.findMany.mockResolvedValue([]);
    const out = await TicketHistoryService.summaries([row(1)]);
    expect(out.get(1)?.recalls).toBe(1999);
  });

  it("evento corrompido (started duplicado) nao derruba a pagina: marca incomplete", async () => {
    dbMock.ticketEvent.findMany.mockResolvedValue([
      ev(1, 1, "created", 0), ev(2, 1, "called", 1, { operatorId: 1 }), ev(3, 1, "started", 2, { operatorId: 1 }),
      ev(4, 1, "started", 3, { operatorId: 1 }), ev(5, 1, "finished", 6, { operatorId: 1 }),
    ]);
    dbMock.operatorDirectory.findMany.mockResolvedValue([]);
    const out = await TicketHistoryService.summaries([row(1)]);
    expect(out.get(1)?.incomplete).toBe(true);
  });
});

describe("TicketHistoryService.timeline", () => {
  it("senha inexistente: null e nenhuma outra consulta", async () => {
    dbMock.ticket.findUnique.mockResolvedValue(null);
    expect(await TicketHistoryService.timeline(99)).toBeNull();
    expect(dbMock.ticketEvent.findMany).not.toHaveBeenCalled();
    expect(dbMock.operatorDirectory.findMany).not.toHaveBeenCalled();
  });

  it("consultas em numero constante: salas deduplicadas em 1 query, etapas em 1", async () => {
    dbMock.ticket.findUnique.mockResolvedValue(row(5, { workflowId: 10 }));
    dbMock.ticketEvent.findMany.mockResolvedValue([
      ev(1, 5, "created", 0), ev(2, 5, "called", 1, { roomId: 3, operatorId: 1 }), ev(3, 5, "started", 2, { roomId: 3, operatorId: 1 }),
      ev(4, 5, "finished", 5, { roomId: 4, operatorId: 1 }),
    ]);
    dbMock.operatorDirectory.findMany.mockResolvedValue([]);
    dbMock.workflowStep.findMany.mockResolvedValue([{ stepOrder: 1, name: "Triagem" }]);
    dbMock.room.findMany.mockResolvedValue([{ id: 3, name: "G1" }]);

    const t = await TicketHistoryService.timeline(5);

    expect(dbMock.room.findMany).toHaveBeenCalledTimes(1);
    expect(dbMock.room.findMany.mock.calls[0][0].where).toEqual({ id: { in: [3, 4] } });
    expect(dbMock.workflowStep.findMany).toHaveBeenCalledTimes(1);
    expect(dbMock.operatorDirectory.findMany).toHaveBeenCalledTimes(1);
    expect(t?.steps[0]).toMatchObject({ step_name: "Triagem", room_name: "G1" });
    expect(t?.events.map((e) => e.room_name)).toEqual([null, "G1", "G1", null]); // sala 4 sem nome => null
  });

  it("sem salas nos eventos: nao consulta salas; diretorio fora do ar => 'Operador #id'", async () => {
    dbMock.ticket.findUnique.mockResolvedValue(row(5));
    dbMock.ticketEvent.findMany.mockResolvedValue([ev(1, 5, "created", 0), ev(2, 5, "called", 1, { operatorId: 2 })]);
    dbMock.operatorDirectory.findMany.mockRejectedValue(new Error("down"));
    const t = await TicketHistoryService.timeline(5);
    expect(dbMock.room.findMany).not.toHaveBeenCalled();
    expect(t?.events[1].operator).toEqual({ id: 2, name: "Operador #2" });
  });

  it("falha na leitura de eventos: degrada para legacy (nao lanca), aviso sem a mensagem do erro", async () => {
    dbMock.ticket.findUnique.mockResolvedValue(row(5));
    dbMock.ticketEvent.findMany.mockRejectedValue(new Error("segredo Maria"));
    dbMock.operatorDirectory.findMany.mockResolvedValue([]);
    const t = await TicketHistoryService.timeline(5);
    expect(t).toMatchObject({ ticket_id: 5, events: [], steps: [], summary: { source: "legacy" } });
    expect(String((console.warn as any).mock.calls[0][0])).not.toContain("Maria");
  });

  it("etapa sem nome no fluxo cai em 'Etapa N'", async () => {
    dbMock.ticket.findUnique.mockResolvedValue(row(5, { workflowId: 10 }));
    dbMock.ticketEvent.findMany.mockResolvedValue([ev(1, 5, "created", 0)]);
    dbMock.operatorDirectory.findMany.mockResolvedValue([]);
    dbMock.workflowStep.findMany.mockResolvedValue([{ stepOrder: 1, name: "" }]);
    const t = await TicketHistoryService.timeline(5);
    expect(t?.steps[0].step_name).toBe("Etapa 1");
  });
});
