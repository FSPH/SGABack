import { describe, it, expect } from "vitest";
import { getNextTicket } from "./ticketQueue.ts";

const t = (id: number, isPriority: boolean, priorityType: string | null = null) => ({ id, isPriority, priorityType });
const level = (m: Record<string, number>) => (x: { priorityType?: string | null }) => m[x.priorityType ?? ""] ?? 1;

describe("getNextTicket: nível da prioridade", () => {
  it("fila vazia => null", () => expect(getNextTicket([])).toBeNull());

  it("sem níveis (todos iguais): prioridade na frente, na ordem de chegada", () => {
    expect(getNextTicket([t(1, false), t(2, true, "A"), t(3, true, "B")])!.id).toBe(2);
    expect(getNextTicket([t(1, false), t(2, false)])!.id).toBe(1);
  });

  it("maior nível é chamado primeiro, mesmo chegando depois", () => {
    const q = [t(1, true, "IDOSO"), t(2, true, "IDOSO80"), t(3, true, "IDOSO80")];
    expect(getNextTicket(q, undefined, level({ IDOSO: 2, IDOSO80: 3 }))!.id).toBe(2); // 80+ antes; entre os 80+, o que chegou primeiro
  });

  it("mesmo nível: ordem de chegada", () => {
    expect(getNextTicket([t(1, true, "GESTANTE"), t(2, true, "PCD")], undefined, level({ GESTANTE: 2, PCD: 2 }))!.id).toBe(1);
  });

  it("alternância ainda força uma senha normal depois de N prioridades seguidas", () => {
    const q = [t(1, true, "IDOSO80"), t(2, false)];
    const recent = [{ isPriority: true }, { isPriority: true }];
    expect(getNextTicket(q, { maxPriorityInRow: 2, recentCalls: recent }, level({ IDOSO80: 3 }))!.id).toBe(2);
    expect(getNextTicket(q, { maxPriorityInRow: 3, recentCalls: recent }, level({ IDOSO80: 3 }))!.id).toBe(1);
  });
});
