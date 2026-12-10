import { describe, it, expect } from "vitest";
import { buildQueueView, orderQueue, type QueueEntry } from "./ticketQueueView.ts";

let n = 0;
const e = (num: string, min: number, prio: string | null = null): QueueEntry => ({ id: ++n, ticketNumber: num, isPriority: !!prio, priorityType: prio, createdAt: new Date(Date.UTC(2026, 11, 2, 12, min)) });
const level = (m: Record<string, number>) => (x: QueueEntry) => m[x.priorityType ?? ""] ?? 1;

describe("ticketQueueView", () => {
  it("ordena como a chamada: maior nível, depois chegada", () => {
    const q = [e("A1", 0), e("A2", 1, "IDOSO"), e("A3", 2, "IDOSO80"), e("A4", 3, "IDOSO")];
    expect(orderQueue(q, level({ IDOSO: 2, IDOSO80: 3 })).map((x) => x.ticketNumber)).toEqual(["A3", "A2", "A4", "A1"]);
  });
  it("posição = quantas passam na frente; marca a minha", () => {
    const q = [e("A1", 0), e("A2", 1), e("A3", 2), e("A4", 3)];
    const v = buildQueueView(q[2].id, q, level({}));
    expect(v.ahead).toBe(2);
    expect(v.line.map((l) => [l.position, l.ticketNumber, l.mine])).toEqual([[1, "A1", false], [2, "A2", false], [3, "A3", true], [4, "A4", false]]);
    expect(v.more).toBe(0);
  });
  it("prioridade ultrapassa: quem chega depois com prioridade passa à frente", () => {
    const q = [e("A1", 0), e("A2", 1, "GESTANTE")];
    expect(buildQueueView(q[0].id, q, level({ GESTANTE: 2 })).ahead).toBe(1);
  });
  it("fila longa mostra só o trecho próximo e conta o resto", () => {
    const q = Array.from({ length: 12 }, (_, i) => e(`A${i + 1}`, i));
    const v = buildQueueView(q[7].id, q, level({}));
    expect(v.ahead).toBe(7);
    expect(v.line[v.line.length - 3].mine).toBe(true);
    expect(v.line.length).toBeLessThanOrEqual(8);
    expect(v.more).toBe(12 - (v.line[0].position - 1 + v.line.length));
  });
  it("não está aguardando: sem fila", () => {
    expect(buildQueueView(999, [e("A1", 0)], level({}))).toEqual({ ahead: 0, line: [], more: 0 });
  });
});
