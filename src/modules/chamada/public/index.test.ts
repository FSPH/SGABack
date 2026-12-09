import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "@prisma/client";
import { createPrismaMock } from "../../../test/prismaMock.ts";

let prismaMock: any = createPrismaMock();
vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));

const createTicket = vi.fn();
vi.mock("../application/TicketService.ts", () => ({ createTicket: (...args: unknown[]) => createTicket(...args) }));

const { chamada, CLEAR_NAMES_BATCH } = await import("./index.ts");

const sqlOf = (call: any[]) => Prisma.sql(call[0], ...call.slice(1));

let tx: any;

beforeEach(() => {
  prismaMock = createPrismaMock();
  tx = createPrismaMock();
  createTicket.mockReset();
});

describe("chamada (porta pública): leitura de unidade/serviço/nomes", () => {
  it("findUnit/findService devolvem DTO próprio (sem campos extras) ou null", async () => {
    prismaMock.unit.findUnique.mockResolvedValue({ id: 1, name: "Centro", isActive: true, createdAt: new Date() });
    prismaMock.service.findUnique.mockResolvedValue({ id: 2, name: "Doação", isActive: false, unitId: 1, prefix: "D" });
    expect(await chamada.findUnit(1)).toEqual({ id: 1, name: "Centro", isActive: true });
    expect(await chamada.findService(2)).toEqual({ id: 2, name: "Doação", isActive: false, unitId: 1 });
    prismaMock.unit.findUnique.mockResolvedValue(null);
    prismaMock.service.findUnique.mockResolvedValue(null);
    expect(await chamada.findUnit(9)).toBeNull();
    expect(await chamada.findService(9)).toBeNull();
  });

  it("namesOf: mapas id -> nome; lista vazia não consulta", async () => {
    prismaMock.unit.findMany.mockResolvedValue([{ id: 1, name: "Centro" }]);
    prismaMock.service.findMany.mockResolvedValue([{ id: 2, name: "Doação" }]);
    const names = await chamada.namesOf([1], [2]);
    expect([...names.units]).toEqual([[1, "Centro"]]);
    expect([...names.services]).toEqual([[2, "Doação"]]);
    expect(prismaMock.unit.findMany.mock.calls[0][0]).toEqual({ where: { id: { in: [1] } }, select: { id: true, name: true } });

    prismaMock.unit.findMany.mockClear();
    prismaMock.service.findMany.mockClear();
    const empty = await chamada.namesOf([], []);
    expect(empty.units.size + empty.services.size).toBe(0);
    expect(prismaMock.unit.findMany).not.toHaveBeenCalled();
    expect(prismaMock.service.findMany).not.toHaveBeenCalled();
  });

  it("findOperatorName delega ao diretório (best-effort)", async () => {
    prismaMock.operatorDirectory.findUnique.mockResolvedValue({ name: "Ana" });
    expect(await chamada.findOperatorName(7)).toBe("Ana");
    prismaMock.operatorDirectory.findUnique.mockRejectedValue(new Error("db"));
    expect(await chamada.findOperatorName(7)).toBeNull();
  });
});

describe("chamada (porta pública): check-in na transação do chamador", () => {
  it("issueScheduledTicket: prioridade Agendado, repassa tx e devolve afterCommit sem executá-lo", async () => {
    const afterCommit = vi.fn(async () => {});
    createTicket.mockResolvedValue({ ticket: { id: 77, extra: "x" }, ticketNumber: "D001P", serviceName: "Doação", afterCommit });
    const issued = await chamada.issueScheduledTicket({ unitId: 1, serviceId: 2, customerName: "Maria" }, tx);
    expect(createTicket).toHaveBeenCalledWith(
      { serviceId: 2, unitId: 1, isPriority: true, priorityType: "scheduled", customerName: "Maria" },
      tx,
    );
    expect(issued.ticket).toEqual({ id: 77, ticketNumber: "D001P", isPriority: true, priorityType: "scheduled", serviceName: "Doação" });
    expect(afterCommit).not.toHaveBeenCalled();
    await issued.afterCommit();
    expect(afterCommit).toHaveBeenCalledTimes(1);
  });

  it("findIssuedTicket lê pela tx (nunca pelo client global) e mapeia o DTO", async () => {
    tx.ticket.findUnique.mockResolvedValue({ id: 5, ticketNumber: "D005P", isPriority: true, priorityType: "scheduled", service: { name: "Doação" }, customerName: "x" });
    expect(await chamada.findIssuedTicket(5, tx)).toEqual({ id: 5, ticketNumber: "D005P", isPriority: true, priorityType: "scheduled", serviceName: "Doação" });
    expect(tx.ticket.findUnique).toHaveBeenCalledWith({ where: { id: 5 }, include: { service: { select: { name: true } } } });
    expect(prismaMock.ticket.findUnique).not.toHaveBeenCalled();

    tx.ticket.findUnique.mockResolvedValue({ id: 6, ticketNumber: "D006P", isPriority: true, priorityType: "scheduled", service: null });
    expect((await chamada.findIssuedTicket(6, tx))?.serviceName).toBe("");
    tx.ticket.findUnique.mockResolvedValue(null);
    expect(await chamada.findIssuedTicket(7, tx)).toBeNull();
  });

  it("isServiceActive lê pela tx; inexistente/inativo => false", async () => {
    tx.service.findUnique.mockResolvedValue({ id: 2, isActive: true });
    expect(await chamada.isServiceActive(2, tx)).toBe(true);
    tx.service.findUnique.mockResolvedValue({ id: 2, isActive: false });
    expect(await chamada.isServiceActive(2, tx)).toBe(false);
    tx.service.findUnique.mockResolvedValue(null);
    expect(await chamada.isServiceActive(2, tx)).toBe(false);
    expect(prismaMock.service.findUnique).not.toHaveBeenCalled();
  });
});

describe("chamada (porta pública): limpeza do nome do doador nas senhas", () => {
  it("clearCustomerNames: só senhas com nome, na tx informada; mantém o vínculo; soma as linhas", async () => {
    tx.$executeRaw.mockResolvedValue(2);
    expect(await chamada.clearCustomerNames([10, 11], tx)).toBe(2);
    expect(prismaMock.$executeRaw).not.toHaveBeenCalled();
    const q = sqlOf(tx.$executeRaw.mock.calls[0]);
    expect(q.sql).toMatch(/UPDATE "tickets" SET "customer_name" = NULL/);
    expect(q.sql).toMatch(/"customer_name" IS NOT NULL/);
    expect(q.sql).not.toMatch(/createdAt/);
    expect(q.values).toEqual([1, 10, 11]); // 1 = empresa do contexto (filtro de tenant no raw SQL)
  });

  it("lista vazia não roda UPDATE", async () => {
    expect(await chamada.clearCustomerNames([], tx)).toBe(0);
    expect(await chamada.clearCustomerNamesCreatedBefore(new Date(), [])).toBe(0);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(prismaMock.$executeRaw).not.toHaveBeenCalled();
  });

  it(`lotes de até ${CLEAR_NAMES_BATCH} ids (sem repetidos); sem tx usa o client global`, async () => {
    const ids = Array.from({ length: 2 * CLEAR_NAMES_BATCH + 500 }, (_, i) => i + 1);
    prismaMock.$executeRaw.mockResolvedValueOnce(1000).mockResolvedValueOnce(3).mockResolvedValueOnce(4);
    expect(await chamada.clearCustomerNames([...ids, 1, 2])).toBe(1007);
    const sizes = prismaMock.$executeRaw.mock.calls.map((c: any[]) => sqlOf(c).values.length);
    expect(sizes).toEqual([CLEAR_NAMES_BATCH + 1, CLEAR_NAMES_BATCH + 1, 500 + 1]); // + empresa
  });

  it("clearCustomerNamesCreatedBefore: filtra pelo corte em cada lote", async () => {
    const cutoff = new Date("2026-11-01T00:00:00Z");
    const ids = Array.from({ length: CLEAR_NAMES_BATCH + 1 }, (_, i) => i + 1);
    prismaMock.$executeRaw.mockResolvedValue(1);
    expect(await chamada.clearCustomerNamesCreatedBefore(cutoff, ids)).toBe(2);
    const calls = prismaMock.$executeRaw.mock.calls.map(sqlOf);
    expect(calls).toHaveLength(2);
    for (const q of calls) {
      expect(q.sql).toMatch(/"customer_name" IS NOT NULL\s+AND "createdAt" < \?/);
      expect(q.values[0]).toEqual(cutoff);
    }
    expect(calls[1].values).toEqual([cutoff, 1, CLEAR_NAMES_BATCH + 1]);

    tx.$executeRaw.mockResolvedValue(1);
    await chamada.clearCustomerNamesCreatedBefore(cutoff, [1], tx);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
  });
});
