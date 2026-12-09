import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPrismaMock } from "../../../test/prismaMock.ts";

const dbMock = createPrismaMock();
vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => dbMock }));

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

describe("TicketEventRecorder: tipos do admin", () => {
  it("aceita admin_skipped/admin_reverted e trunca o motivo em 120", async () => {
    await TicketEventRecorder.record({ ticketId: 5, eventType: "admin_skipped", operatorId: 9, step: 1, reason: "x".repeat(300) });
    await TicketEventRecorder.record({ ticketId: 5, eventType: "admin_reverted", operatorId: 9, step: 2 });
    const rows = dbMock.ticketEvent.create.mock.calls.map((c: any) => c[0].data);
    expect(rows.map((r: any) => r.eventType)).toEqual(["admin_skipped", "admin_reverted"]);
    expect(rows[0].reason).toHaveLength(120);
  });
});

describe("TicketEventRecorder", () => {
  it("grava o evento com occurredAt do servidor e campos normalizados", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-19T12:00:00Z"));
    await TicketEventRecorder.record({ ticketId: 7, eventType: "called", roomId: 3, operatorId: 5, fromStatus: "waiting", toStatus: "called", step: 1 });
    expect(dbMock.ticketEvent.create).toHaveBeenCalledWith({
      data: {
        empresaOperadoraId: 1, ticketId: 7, eventType: "called", occurredAt: new Date("2026-10-19T12:00:00Z"), roomId: 3, operatorId: 5,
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

  it("dedupe: exatamente 2000ms depois ja grava (limite exclusivo)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-19T12:00:00Z"));
    await TicketEventRecorder.record({ ticketId: 1, eventType: "called" });
    vi.setSystemTime(new Date("2026-10-19T12:00:01.999Z"));
    await TicketEventRecorder.record({ ticketId: 1, eventType: "called" });
    expect(dbMock.ticketEvent.create).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2026-10-19T12:00:02.000Z"));
    await TicketEventRecorder.record({ ticketId: 1, eventType: "called" });
    expect(dbMock.ticketEvent.create).toHaveBeenCalledTimes(2);
  });

  it("limite de rastreio (5000 chaves): nao lanca, limpa o mapa e continua deduplicando o mais novo", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-19T12:00:00Z"));
    for (let i = 1; i <= 5000; i++) await TicketEventRecorder.record({ ticketId: i, eventType: "called" });
    expect(dbMock.ticketEvent.create).toHaveBeenCalledTimes(5000);
    await TicketEventRecorder.record({ ticketId: 5001, eventType: "called" }); // estoura: limpa tudo
    await TicketEventRecorder.record({ ticketId: 5001, eventType: "called" }); // deduplicado
    expect(dbMock.ticketEvent.create).toHaveBeenCalledTimes(5001);
    await TicketEventRecorder.record({ ticketId: 1, eventType: "called" }); // chave antiga foi descartada
    expect(dbMock.ticketEvent.create).toHaveBeenCalledTimes(5002);
  });

  it("reason vazio ou ausente vira null", async () => {
    await TicketEventRecorder.record({ ticketId: 1, eventType: "cancelled", reason: "" });
    await TicketEventRecorder.record({ ticketId: 2, eventType: "cancelled" });
    expect(dbMock.ticketEvent.create.mock.calls.map((c: any) => c[0].data.reason)).toEqual([null, null]);
  });

  it("trunca o motivo (nunca guarda texto longo)", async () => {
    await TicketEventRecorder.record({ ticketId: 1, eventType: "cancelled", reason: "x".repeat(500) });
    expect(dbMock.ticketEvent.create.mock.calls[0][0].data.reason).toHaveLength(120);
  });

  describe("recordMany", () => {
    it("grava em lote com 1 INSERT e aplica o dedupe por (ticket, tipo)", async () => {
      dbMock.ticketEvent.createMany.mockResolvedValue({ count: 2 });
      await TicketEventRecorder.record({ ticketId: 2, eventType: "lost" });
      await TicketEventRecorder.recordMany([
        { ticketId: 1, eventType: "lost", toStatus: "perdida", reason: "x".repeat(300) },
        { ticketId: 2, eventType: "lost" }, // duplicado na janela de 2s
        { ticketId: 3, eventType: "lost" },
      ]);
      expect(dbMock.ticketEvent.createMany).toHaveBeenCalledTimes(1);
      const { data } = dbMock.ticketEvent.createMany.mock.calls[0][0];
      expect(data.map((d: any) => d.ticketId)).toEqual([1, 3]);
      expect(data[0].reason).toHaveLength(120);
    });

    it("lista vazia ou toda duplicada nao consulta o banco", async () => {
      await TicketEventRecorder.recordMany([]);
      await TicketEventRecorder.record({ ticketId: 5, eventType: "lost" });
      await TicketEventRecorder.recordMany([{ ticketId: 5, eventType: "lost" }]);
      expect(dbMock.ticketEvent.createMany).not.toHaveBeenCalled();
    });

    it("duplicado dentro do mesmo lote vira uma linha so; todas com o mesmo occurredAt do servidor", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-10-19T12:00:00Z"));
      dbMock.ticketEvent.createMany.mockResolvedValue({ count: 2 });
      await TicketEventRecorder.recordMany([
        { ticketId: 1, eventType: "lost" }, { ticketId: 1, eventType: "lost" }, { ticketId: 2, eventType: "lost" },
      ]);
      const { data } = dbMock.ticketEvent.createMany.mock.calls[0][0];
      expect(data.map((d: any) => d.ticketId)).toEqual([1, 2]);
      expect(data.every((d: any) => d.occurredAt.getTime() === new Date("2026-10-19T12:00:00Z").getTime())).toBe(true);
    });

    it("nunca lanca: falha vira warn", async () => {
      dbMock.ticketEvent.createMany.mockRejectedValue(Object.assign(new Error("boom"), { code: "P2021" }));
      await expect(TicketEventRecorder.recordMany([{ ticketId: 9, eventType: "lost" }])).resolves.toBeUndefined();
      expect(String((console.warn as any).mock.calls[0][0])).toContain("P2021");
    });
  });
});
