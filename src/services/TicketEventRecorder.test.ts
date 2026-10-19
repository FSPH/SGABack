import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPrismaMock } from "../test/prismaMock.ts";

const dbMock = createPrismaMock();
vi.mock("../lib/prisma.ts", () => ({ db: () => dbMock }));

const { TicketEventRecorder, resetTicketEventDedupe } = await import("./TicketEventRecorder.ts");

beforeEach(() => {
  vi.clearAllMocks();
  resetTicketEventDedupe();
  dbMock.ticketEvent.create.mockResolvedValue({});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("TicketEventRecorder", () => {
  it("grava o evento com occurredAt do servidor e campos normalizados", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-19T12:00:00Z"));
    await TicketEventRecorder.record({ ticketId: 7, eventType: "called", roomId: 3, operatorId: 5, fromStatus: "waiting", toStatus: "called", step: 1 });
    expect(dbMock.ticketEvent.create).toHaveBeenCalledWith({
      data: {
        ticketId: 7, eventType: "called", occurredAt: new Date("2026-10-19T12:00:00Z"), roomId: 3, operatorId: 5,
        fromStatus: "waiting", toStatus: "called", step: 1, reason: null,
      },
    });
  });

  it("nunca lança: falha do banco vira warn", async () => {
    dbMock.ticketEvent.create.mockRejectedValue(new Error("relation ticket_events does not exist"));
    await expect(TicketEventRecorder.record({ ticketId: 1, eventType: "created" })).resolves.toBeUndefined();
    expect(console.warn).toHaveBeenCalled();
  });

  it("catch: log não contém a mensagem do Prisma (só nome/código)", async () => {
    dbMock.ticketEvent.create.mockRejectedValue(Object.assign(new Error("Unique violation em Maria Secreta"), { code: "P2002" }));
    await TicketEventRecorder.record({ ticketId: 9, eventType: "called" });
    const logged = String((console.warn as any).mock.calls[0].join(" "));
    expect(logged).toContain("P2002");
    expect(logged).not.toContain("Maria Secreta");
  });

  it("não lança nem se db() explodir de forma síncrona", async () => {
    dbMock.ticketEvent.create.mockImplementation(() => { throw new Error("boom"); });
    await expect(TicketEventRecorder.record({ ticketId: 2, eventType: "paused" })).resolves.toBeUndefined();
  });

  it("dedupe: mesmo ticket+tipo em <2s é ignorado; tipo diferente ou após 2s grava", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-19T12:00:00Z"));
    await TicketEventRecorder.record({ ticketId: 1, eventType: "called" });
    await TicketEventRecorder.record({ ticketId: 1, eventType: "called" });
    expect(dbMock.ticketEvent.create).toHaveBeenCalledTimes(1);
    await TicketEventRecorder.record({ ticketId: 1, eventType: "started" });
    await TicketEventRecorder.record({ ticketId: 2, eventType: "called" });
    expect(dbMock.ticketEvent.create).toHaveBeenCalledTimes(3);
    vi.setSystemTime(new Date("2026-10-19T12:00:02.500Z"));
    await TicketEventRecorder.record({ ticketId: 1, eventType: "called" });
    expect(dbMock.ticketEvent.create).toHaveBeenCalledTimes(4);
  });

  it("trunca o motivo (nunca guarda texto longo)", async () => {
    await TicketEventRecorder.record({ ticketId: 1, eventType: "cancelled", reason: "x".repeat(500) });
    expect(dbMock.ticketEvent.create.mock.calls[0][0].data.reason).toHaveLength(120);
  });
});
