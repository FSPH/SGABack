import { describe, it, expect } from "vitest";
import { buildTimeline, operatorTimings, stepWaits, stepEnteredBy, type TimelineEvent } from "./workflowTimings.ts";

const T0 = new Date("2026-10-19T13:00:00Z").getTime();
const at = (min: number) => new Date(T0 + min * 60_000);

let seq = 0;
function ev(ticketId: number, eventType: string, min: number, over: Partial<TimelineEvent> = {}): TimelineEvent {
  seq++;
  return { id: seq, ticketId, workflowId: 1, eventType, occurredAt: at(min), operatorId: null, step: 1, ...over };
}
const steps = (events: TimelineEvent[]) => stepWaits(buildTimeline(events));
const ops = (events: TimelineEvent[]) => operatorTimings(buildTimeline(events));

describe("stepEnteredBy", () => {
  it("forwarded/admin_skipped => origem+1; admin_reverted => origem-1; demais ou sem step => null", () => {
    expect(stepEnteredBy({ eventType: "forwarded", step: 1 })).toBe(2);
    expect(stepEnteredBy({ eventType: "admin_skipped", step: 2 })).toBe(3);
    expect(stepEnteredBy({ eventType: "admin_reverted", step: 3 })).toBe(2);
    expect(stepEnteredBy({ eventType: "called", step: 3 })).toBeNull();
    expect(stepEnteredBy({ eventType: "admin_skipped", step: null })).toBeNull();
  });
});

describe("movimentação do admin (admin_skipped/admin_reverted)", () => {
  it("stepWaits: admin_skipped(1) é entrada da etapa 2", () => {
    const r = steps([
      ev(1, "created", 0),
      ev(1, "called", 4, { step: 1 }),
      ev(1, "admin_skipped", 5, { step: 1 }),
      ev(1, "called", 15, { step: 2 }),
    ]);
    expect(r.incompleteTickets).toBe(0);
    expect(r.items.map((i) => [i.stepOrder, i.avg])).toEqual([[1, 4], [2, 10]]);
  });

  it("stepWaits: admin_reverted(2) é entrada da etapa 1 (não vira etapa fantasma)", () => {
    const r = steps([
      ev(2, "created", 0),
      ev(2, "forwarded", 3, { step: 1 }),
      ev(2, "called", 5, { step: 2 }),
      ev(2, "admin_reverted", 6, { step: 2 }),
      ev(2, "called", 20, { step: 1 }),
    ]);
    expect(r.incompleteTickets).toBe(0);
    expect(r.items.map((i) => i.stepOrder)).toEqual([1, 2]);
  });

  it("stepWaits: evento admin sem step => incompleto", () => {
    expect(steps([ev(1, "created", 0), ev(1, "admin_skipped", 1, { step: null })]).incompleteTickets).toBe(1);
  });

  it("walkTimeline: admin fecha o atendimento aberto sem anomalia; sem atendimento aberto também não é anomalia", () => {
    const r = ops([
      ev(1, "created", 0),
      ev(1, "called", 1, { operatorId: 7 }),
      ev(1, "started", 2, { operatorId: 7 }),
      ev(1, "admin_skipped", 12, { operatorId: 99 }),
      ev(1, "admin_reverted", 13, { operatorId: 99, step: 2 }),
    ]);
    expect(r.incompleteTickets).toBe(0);
    expect(r.items[0]).toMatchObject({ operatorId: 7, service: { count: 1, avg: 10 } });
  });

  it("walkTimeline: pausa aberta é descontada até o instante da movimentação", () => {
    const r = ops([
      ev(1, "created", 0),
      ev(1, "called", 1, { operatorId: 7 }),
      ev(1, "started", 2, { operatorId: 7 }),
      ev(1, "paused", 6, { operatorId: 7 }),
      ev(1, "admin_reverted", 10, { operatorId: 99 }),
    ]);
    expect(r.items[0].service.avg).toBe(4);
  });
});
