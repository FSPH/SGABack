import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPrismaMock } from "../../../test/prismaMock.ts";

const dbMock = createPrismaMock();
vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => dbMock }));

const { TicketModel } = await import("./Ticket.ts");
const { resetTicketEventDedupe } = await import("../application/TicketEventRecorder.ts");

beforeEach(() => {
  vi.clearAllMocks();
  resetTicketEventDedupe();
  dbMock.ticketEvent.createMany.mockResolvedValue({ count: 0 });
  dbMock.ticketEvent.findMany.mockReset();
  dbMock.ticketEvent.findMany.mockResolvedValue([]);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("TicketModel.markOldAsLost", () => {
  it("sem senhas abertas de dias anteriores: nao atualiza nem grava evento", async () => {
    dbMock.ticket.findMany.mockResolvedValue([]);
    expect(await TicketModel.markOldAsLost()).toEqual({ count: 0 });
    expect(dbMock.ticket.updateMany).not.toHaveBeenCalled();
    expect(dbMock.ticketEvent.createMany).not.toHaveBeenCalled();
  });

  it("marca como perdida e grava 1 evento 'lost' por senha efetivamente alterada (em lote)", async () => {
    dbMock.ticket.findMany
      .mockResolvedValueOnce([
        { id: 1, status: "waiting", roomId: null, operatorId: null, currentStep: 1 },
        { id: 2, status: "in_service", roomId: 4, operatorId: 9, currentStep: 2 },
        { id: 3, status: "called", roomId: 4, operatorId: 9, currentStep: null },
      ])
      .mockResolvedValueOnce([{ id: 1 }, { id: 2 }]); // a 3 foi encerrada por uma operadora no meio
    dbMock.ticket.updateMany.mockResolvedValue({ count: 2 });

    const r = await TicketModel.markOldAsLost();

    expect(r).toEqual({ count: 2 });
    expect(dbMock.ticket.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: { in: [1, 2, 3] }, status: { in: ["waiting", "called", "paused", "in_service"] } },
      data: { status: "perdida" },
    });
    expect(dbMock.ticketEvent.createMany).toHaveBeenCalledTimes(1);
    const { data } = dbMock.ticketEvent.createMany.mock.calls[0][0];
    expect(data).toHaveLength(2);
    expect(data[0]).toMatchObject({ ticketId: 1, eventType: "lost", fromStatus: "waiting", toStatus: "perdida", step: 1, operatorId: null, reason: "day_rollover" });
    expect(data[1]).toMatchObject({ ticketId: 2, eventType: "lost", fromStatus: "in_service", roomId: 4, step: 2, operatorId: null });
  });

  it("falha ao gravar eventos nao lanca e o update permanece", async () => {
    dbMock.ticket.findMany
      .mockResolvedValueOnce([{ id: 1, status: "waiting", roomId: null, operatorId: null, currentStep: 1 }])
      .mockResolvedValueOnce([{ id: 1 }]);
    dbMock.ticket.updateMany.mockResolvedValue({ count: 1 });
    dbMock.ticketEvent.createMany.mockRejectedValue(new Error("down"));
    await expect(TicketModel.markOldAsLost()).resolves.toEqual({ count: 1 });
  });

  it("filtra so abertas (waiting/called/paused/in_service) criadas antes de hoje", async () => {
    dbMock.ticket.findMany.mockResolvedValue([]);
    await TicketModel.markOldAsLost();
    const where = dbMock.ticket.findMany.mock.calls[0][0].where;
    expect(where.status.in).toEqual(["waiting", "called", "paused", "in_service"]);
    expect(where.createdAt.lt).toBeInstanceOf(Date);
    expect(where.createdAt.lt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("currentStep nulo vira etapa 1 no evento lost; roomId e fromStatus preservados", async () => {
    dbMock.ticket.findMany
      .mockResolvedValueOnce([{ id: 3, status: "paused", roomId: 4, operatorId: 9, currentStep: null }])
      .mockResolvedValueOnce([{ id: 3 }]);
    dbMock.ticket.updateMany.mockResolvedValue({ count: 1 });
    await TicketModel.markOldAsLost();
    const { data } = dbMock.ticketEvent.createMany.mock.calls[0][0];
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({ ticketId: 3, step: 1, roomId: 4, fromStatus: "paused", operatorId: null });
  });

  it("todas encerradas no meio (nenhuma perdida no re-select): retorna o count do update e nao grava evento", async () => {
    dbMock.ticket.findMany
      .mockResolvedValueOnce([{ id: 1, status: "waiting", roomId: null, operatorId: null, currentStep: 1 }])
      .mockResolvedValueOnce([]);
    dbMock.ticket.updateMany.mockResolvedValue({ count: 1 });
    await expect(TicketModel.markOldAsLost()).resolves.toEqual({ count: 1 });
    expect(dbMock.ticketEvent.createMany).not.toHaveBeenCalled();
  });

  it("falha do recorder: aviso sem dados pessoais e resultado do update intacto", async () => {
    dbMock.ticket.findMany
      .mockResolvedValueOnce([{ id: 1, status: "waiting", roomId: null, operatorId: 9, currentStep: 1 }])
      .mockResolvedValueOnce([{ id: 1 }]);
    dbMock.ticket.updateMany.mockResolvedValue({ count: 1 });
    dbMock.ticketEvent.createMany.mockRejectedValue(Object.assign(new Error("Maria Secreta"), { code: "P2021" }));
    await expect(TicketModel.markOldAsLost()).resolves.toEqual({ count: 1 });
    const logged = String((console.warn as any).mock.calls[0].join(" "));
    expect(logged).toContain("P2021");
    expect(logged).not.toContain("Maria Secreta");
  });

  it("falha no re-select das perdidas nao lanca (updateMany ja commitado): aviso so com o nome do erro", async () => {
    dbMock.ticket.findMany
      .mockResolvedValueOnce([{ id: 1, status: "waiting", roomId: null, operatorId: null, currentStep: 1 }])
      .mockRejectedValueOnce(new Error("conexao caiu Maria"));
    dbMock.ticket.updateMany.mockResolvedValue({ count: 1 });
    await expect(TicketModel.markOldAsLost()).resolves.toEqual({ count: 1 });
    expect(dbMock.ticketEvent.createMany).not.toHaveBeenCalled();
    const logged = String((console.warn as any).mock.calls[0].join(" "));
    expect(logged).toContain("Error");
    expect(logged).not.toContain("Maria");
  });

  it("falha ao checar eventos 'lost' existentes tambem nao lanca nem grava", async () => {
    dbMock.ticket.findMany
      .mockResolvedValueOnce([{ id: 1, status: "waiting", roomId: null, operatorId: null, currentStep: 1 }])
      .mockResolvedValueOnce([{ id: 1 }]);
    dbMock.ticket.updateMany.mockResolvedValue({ count: 1 });
    dbMock.ticketEvent.findMany.mockRejectedValue(new Error("down"));
    await expect(TicketModel.markOldAsLost()).resolves.toEqual({ count: 1 });
    expect(dbMock.ticketEvent.createMany).not.toHaveBeenCalled();
  });

  it("nao duplica: senhas que ja tem evento 'lost' sao puladas", async () => {
    dbMock.ticket.findMany
      .mockResolvedValueOnce([
        { id: 1, status: "waiting", roomId: null, operatorId: null, currentStep: 1 },
        { id: 2, status: "called", roomId: null, operatorId: null, currentStep: 1 },
      ])
      .mockResolvedValueOnce([{ id: 1 }, { id: 2 }]);
    dbMock.ticket.updateMany.mockResolvedValue({ count: 2 });
    dbMock.ticketEvent.findMany.mockResolvedValue([{ ticketId: 1 }]);
    await TicketModel.markOldAsLost();
    expect(dbMock.ticketEvent.findMany.mock.calls[0][0].where).toEqual({ ticketId: { in: [1, 2] }, eventType: "lost" });
    const { data } = dbMock.ticketEvent.createMany.mock.calls[0][0];
    expect(data.map((d: any) => d.ticketId)).toEqual([2]);
  });

  it("processa em lotes de 500 e soma os counts", async () => {
    const open = Array.from({ length: 1100 }, (_, i) => ({ id: i + 1, status: "waiting", roomId: null, operatorId: null, currentStep: 1 }));
    dbMock.ticket.findMany.mockImplementation(async (args: any) =>
      args.where.status === "perdida" ? args.where.id.in.map((id: number) => ({ id })) : open);
    dbMock.ticket.updateMany.mockImplementation(async (args: any) => ({ count: args.where.id.in.length }));

    const r = await TicketModel.markOldAsLost();

    expect(r).toEqual({ count: 1100 });
    const sizes = dbMock.ticket.updateMany.mock.calls.map((c: any) => c[0].where.id.in.length);
    expect(sizes).toEqual([500, 500, 100]);
    expect(dbMock.ticketEvent.createMany).toHaveBeenCalledTimes(3);
    dbMock.ticket.findMany.mockReset();
  });

  it("updateMany sem linhas alteradas nao grava evento", async () => {
    dbMock.ticket.findMany.mockResolvedValueOnce([{ id: 1, status: "waiting", roomId: null, operatorId: null, currentStep: 1 }]);
    dbMock.ticket.updateMany.mockResolvedValue({ count: 0 });
    await TicketModel.markOldAsLost();
    expect(dbMock.ticketEvent.createMany).not.toHaveBeenCalled();
  });
});

describe("TicketModel.updateStatusIf", () => {
  it("UPDATE condicional aos status de origem; true só quando exatamente uma linha mudou", async () => {
    dbMock.ticket.updateMany.mockResolvedValue({ count: 1 });
    expect(await TicketModel.updateStatusIf(7, ["called", "paused"], "absent", { finishedAt: new Date(0) })).toBe(true);
    expect(dbMock.ticket.updateMany).toHaveBeenCalledWith({
      where: { id: 7, status: { in: ["called", "paused"] } },
      data: { status: "absent", finishedAt: new Date(0) },
    });
  });

  it("false quando outra requisição já mudou o status (count 0)", async () => {
    dbMock.ticket.updateMany.mockResolvedValue({ count: 0 });
    expect(await TicketModel.updateStatusIf(7, ["called"], "in_service")).toBe(false);
  });
});

describe("TicketModel.updateStatusIf: extraWhere e precedência do status", () => {
  it("extraWhere entra no WHERE (sem sobrescrever id/status) e additionalData nunca sobrescreve status", async () => {
    dbMock.ticket.updateMany.mockResolvedValue({ count: 1 });
    await TicketModel.updateStatusIf(7, ["absent"], "called", { status: "finished", calledAt: new Date(1) }, { roomId: 3, id: 999, status: "x" } as any);
    expect(dbMock.ticket.updateMany).toHaveBeenCalledWith({
      where: { roomId: 3, id: 7, status: { in: ["absent"] } },
      data: { calledAt: new Date(1), status: "called" },
    });
  });
});
