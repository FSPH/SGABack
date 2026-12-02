import { describe, it, expect } from "vitest";
import { buildTicketTimeline, type DetailedTimelineEvent, type TicketTimelineInput, type TimelineNames } from "./ticketTimeline.ts";

const T0 = new Date("2026-10-19T13:00:00Z").getTime();
const at = (min: number) => new Date(T0 + min * 60_000);

let seq = 0;
function ev(eventType: string, min: number, over: Partial<DetailedTimelineEvent> = {}): DetailedTimelineEvent {
  seq++;
  return {
    id: seq, ticketId: 1, workflowId: 1, eventType, occurredAt: at(min), operatorId: null, step: 1,
    roomId: null, fromStatus: null, toStatus: null, reason: null, ...over,
  };
}

const ticket: TicketTimelineInput = { id: 1, createdAt: at(0), calledAt: null, startedAt: null, finishedAt: null, operatorId: null };
const names: TimelineNames = {
  operator: (id) => ({ id, name: `Op ${id}` }),
  step: (n) => `Etapa ${n}`,
  room: (id) => `Sala ${id}`,
};
const build = (events: DetailedTimelineEvent[]) => buildTicketTimeline(ticket, events, names);

describe("buildTicketTimeline - movimentação do admin", () => {
  it("admin_skipped(N) é a entrada da etapa N+1, fecha o atendimento aberto e não conta como transfer/recall", () => {
    const r = build([
      ev("created", 0),
      ev("called", 2, { operatorId: 7, roomId: 3, step: 1 }),
      ev("started", 3, { operatorId: 7, roomId: 3, step: 1 }),
      ev("admin_skipped", 10, { operatorId: 99, roomId: 3, step: 1, fromStatus: "in_service", toStatus: "waiting", reason: "ajuste" }),
      ev("called", 14, { operatorId: 8, roomId: 4, step: 2 }),
    ]);
    expect(r.summary).toMatchObject({ transfers: 0, recalls: 0, steps: 2, incomplete: false });
    expect(r.steps.map((s) => s.step)).toEqual([1, 2]);
    expect(r.steps[0]).toMatchObject({ ended_at: at(10).toISOString(), gross_service_min: 7, anomalous: false });
    expect(r.steps[1]).toMatchObject({ entered_at: at(10).toISOString(), wait_min: 4 });
    expect(r.events.find((e) => e.event_type === "admin_skipped")).toMatchObject({
      step: 1, reason: "ajuste", operator: { id: 99, name: "Op 99" },
    });
  });

  it("admin_reverted(N) é a entrada da etapa N-1; não é terminal", () => {
    const r = build([
      ev("created", 0),
      ev("called", 2, { step: 1, operatorId: 7 }),
      ev("started", 3, { step: 1, operatorId: 7 }),
      ev("forwarded", 5, { step: 1, operatorId: 7 }),
      ev("called", 6, { step: 2, operatorId: 8 }),
      ev("admin_reverted", 8, { step: 2, operatorId: 99 }),
      ev("called", 12, { step: 1, operatorId: 7 }),
    ]);
    expect(r.steps.map((s) => s.step)).toEqual([1, 2]);
    expect(r.summary).toMatchObject({ transfers: 1, recalls: 0, incomplete: false, finished_by: null, total_elapsed_min: null });
  });

  it("admin_skipped sem atendimento aberto não marca a etapa como anômala", () => {
    const r = build([ev("created", 0), ev("called", 1, { operatorId: 7 }), ev("admin_skipped", 2, { operatorId: 99 })]);
    expect(r.steps.map((s) => s.step)).toEqual([1, 2]);
    expect(r.steps[0].anomalous).toBe(false);
    expect(r.steps[1].entered_at).toBe(at(2).toISOString());
  });
});
