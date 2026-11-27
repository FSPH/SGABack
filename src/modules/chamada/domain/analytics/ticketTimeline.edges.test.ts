import { describe, it, expect } from "vitest";
import { buildTicketTimeline, type DetailedTimelineEvent, type TicketTimelineInput, type TimelineNames } from "./ticketTimeline.ts";
import { MAX_PLAUSIBLE_MIN } from "./workflowTimings.ts";

const T0 = new Date("2026-10-19T13:00:00Z").getTime();
const at = (min: number) => new Date(T0 + min * 60_000);

let seq = 0;
function ev(eventType: string, min: number, over: Partial<DetailedTimelineEvent> = {}): DetailedTimelineEvent {
  seq++;
  return {
    id: seq, ticketId: 1, workflowId: null, eventType, occurredAt: at(min), operatorId: null, step: 1,
    roomId: null, fromStatus: null, toStatus: null, reason: null, ...over,
  };
}

const ticket: TicketTimelineInput = { id: 1, createdAt: at(0), calledAt: null, startedAt: null, finishedAt: null, operatorId: null };
const names: TimelineNames = {
  operator: (id) => ({ id, name: `Op ${id}` }),
  step: (n) => `Etapa ${n}`,
  room: (id) => `Sala ${id}`,
};
const build = (events: DetailedTimelineEvent[], t = ticket) => buildTicketTimeline(t, events, names);
const op1 = { operatorId: 1 };

describe("bordas: reabertura apos terminal", () => {
  it("absent -> called -> started -> finished: vale o ultimo terminal e a ultima chamada", () => {
    const r = build([
      ev("created", 0), ev("called", 1, { operatorId: 1 }), ev("absent", 2, { operatorId: 1 }),
      ev("called", 5, { operatorId: 2 }), ev("started", 6, { operatorId: 2 }), ev("finished", 10, { operatorId: 2 }),
    ]);
    expect(r.summary).toMatchObject({
      started_by: { id: 2, name: "Op 2" }, finished_by: { id: 2, name: "Op 2" },
      total_elapsed_min: 10, total_service_min: 4, total_wait_min: 1, incomplete: false,
    });
    expect(r.steps[0]).toMatchObject({ response_min: 1, ended_at: at(10).toISOString(), gross_service_min: 4 });
  });

  it("finished -> started de novo: sem terminal em vigor e marcado incomplete", () => {
    const r = build([
      ev("created", 0), ev("called", 1, op1), ev("started", 2, op1), ev("finished", 5, op1), ev("started", 7, op1),
    ]);
    expect(r.summary).toMatchObject({ finished_by: null, total_elapsed_min: null, incomplete: true });
    expect(r.steps[0].ended_at).toBeNull();
  });

  it("evento apos o terminal que nao reabre (recalled) mantem o terminal", () => {
    const r = build([ev("created", 0), ev("called", 1, op1), ev("absent", 2, op1), ev("recalled", 3, op1)]);
    expect(r.summary).toMatchObject({ finished_by: { id: 1, name: "Op 1" }, total_elapsed_min: 2 });
  });
});

describe("bordas: encerramentos sem started", () => {
  it("cancelled sem started: sem bruto/liquido/pausa; espera valida; finished_by = operador do cancelamento", () => {
    const r = build([ev("created", 0), ev("called", 3, { operatorId: 4 }), ev("cancelled", 6, { operatorId: 5, reason: "r" })]);
    expect(r.summary).toMatchObject({ started_by: null, finished_by: { id: 5, name: "Op 5" }, total_elapsed_min: 6, incomplete: false });
    expect(r.steps[0]).toMatchObject({
      wait_min: 3, response_min: null, started_at: null, gross_service_min: null, net_service_min: null,
      paused_min: null, ended_at: at(6).toISOString(), end_operator: { id: 5, name: "Op 5" },
    });
    expect(r.summary.total_service_min).toBeNull();
    expect(r.summary.total_paused_min).toBeNull();
  });

  it("lost apos called (sem started): espera mantida, ninguem finalizou", () => {
    const r = build([ev("created", 0), ev("called", 3, { operatorId: 4 }), ev("lost", 100, { operatorId: 4 })]);
    expect(r.steps[0]).toMatchObject({ wait_min: 3, end_operator: null, ended_at: at(100).toISOString(), gross_service_min: null });
    expect(r.summary).toMatchObject({ finished_by: null, total_elapsed_min: 100, started_by: null });
  });

  it("lost na etapa 2 apos forwarded: etapa 2 so tem entrada e fim", () => {
    const r = build([
      ev("created", 0), ev("called", 1, op1), ev("started", 2, op1), ev("forwarded", 5, op1), ev("lost", 50, { step: 2 }),
    ]);
    expect(r.steps).toHaveLength(2);
    expect(r.steps[1]).toMatchObject({ entered_at: at(5).toISOString(), called_at: null, wait_min: null, ended_at: at(50).toISOString() });
    expect(r.steps[0].ended_at).toBe(at(5).toISOString());
    expect(r.summary).toMatchObject({ incomplete: false, transfers: 1 });
  });
});

describe("bordas: etapa N sem forwarded anterior", () => {
  it("sem forwarded entre etapas: incomplete, sem lancar; o started da etapa 2 vira duplicado e o atendimento fica na etapa 1", () => {
    const r = build([
      ev("created", 0), ev("called", 2, { step: 1, operatorId: 1 }), ev("started", 3, { step: 1, operatorId: 1 }),
      ev("called", 20, { step: 2, operatorId: 2 }), ev("started", 21, { step: 2, operatorId: 2 }),
      ev("finished", 31, { step: 2, operatorId: 3 }),
    ]);
    expect(r.summary).toMatchObject({ incomplete: true, transfers: 0, steps: 2 });
    // comportamento degradado documentado: o atendimento aberto na etapa 1 so fecha no finished (31)
    expect(r.steps[0]).toMatchObject({ ended_at: at(31).toISOString(), gross_service_min: 28 });
    expect(r.steps[1]).toMatchObject({ entered_at: null, wait_min: null, gross_service_min: null });
  });

  it("forwarded de etapa 3 sem etapa 2: etapas intermediarias aparecem e marcam incomplete", () => {
    const r = build([ev("created", 0), ev("forwarded", 5, { step: 3 })]);
    expect(r.steps.map((s) => s.step)).toEqual([1, 3, 4]);
    expect(r.summary.incomplete).toBe(true);
  });
});

describe("bordas: empate de occurredAt", () => {
  const tie = (calledId: number, startedId: number) => build([
    ev("created", 0, { id: 6999 }),
    ev("called", 2, { operatorId: 1, id: calledId }),
    ev("started", 2, { operatorId: 1, id: startedId }),
    ev("finished", 5, { operatorId: 1, id: 7100 }),
  ]);

  it("called com id menor que started: sequencia valida", () => {
    const r = tie(7000, 7001);
    expect(r.summary.incomplete).toBe(false);
    expect(r.steps[0].response_min).toBe(0);
  });

  it("started com id menor que called: o id desempata (started sem called => incomplete)", () => {
    const r = tie(7001, 7000);
    expect(r.summary.incomplete).toBe(true);
    expect(r.events.map((e) => e.event_type)).toEqual(["created", "started", "called", "finished"]);
    expect(r.steps[0].response_min).toBeNull();
  });
});

describe("bordas: pausas", () => {
  const mk = (...rest: DetailedTimelineEvent[]) =>
    build([ev("created", 0), ev("called", 1, op1), ev("started", 2, op1), ...rest]);

  it("pausa aberta encerrada por forwarded: descontada ate o encaminhamento", () => {
    const r = mk(ev("paused", 4), ev("forwarded", 8, op1));
    expect(r.steps[0]).toMatchObject({ gross_service_min: 6, paused_min: 4, net_service_min: 2 });
  });

  it("varias pausas retomadas somam", () => {
    const r = mk(ev("paused", 3), ev("resumed", 4), ev("paused", 6), ev("resumed", 8), ev("finished", 10, op1));
    expect(r.steps[0]).toMatchObject({ gross_service_min: 8, paused_min: 3, net_service_min: 5 });
  });

  it("paused duplicado mantem a primeira pausa", () => {
    const r = mk(ev("paused", 3), ev("paused", 5), ev("resumed", 7), ev("finished", 10, op1));
    expect(r.steps[0]).toMatchObject({ paused_min: 4, net_service_min: 4 });
  });

  it("resumed sem pausa e ignorado", () => {
    const r = mk(ev("resumed", 4), ev("finished", 10, op1));
    expect(r.steps[0]).toMatchObject({ paused_min: 0, net_service_min: 8 });
  });

  it("pausa aberta com lost: desconta ate o lost", () => {
    const r = mk(ev("paused", 4), ev("lost", 10));
    expect(r.steps[0]).toMatchObject({ gross_service_min: 8, paused_min: 6, net_service_min: 2 });
    expect(r.summary.finished_by).toBeNull();
  });
});

describe("bordas: anomalous (> 24h) por campo", () => {
  it("espera exatamente 24h nao e anomala; 24h+1min e", () => {
    const ok = build([ev("created", 0), ev("called", MAX_PLAUSIBLE_MIN, op1)]);
    expect(ok.steps[0]).toMatchObject({ wait_min: MAX_PLAUSIBLE_MIN, anomalous: false });
    const bad = build([ev("created", 0), ev("called", MAX_PLAUSIBLE_MIN + 1, op1)]);
    expect(bad.steps[0]).toMatchObject({ wait_min: MAX_PLAUSIBLE_MIN + 1, anomalous: true });
  });

  it("resposta > 24h marca anomalous; incomplete segue false (flags independentes)", () => {
    const r = build([
      ev("created", 0), ev("called", 1, op1), ev("started", MAX_PLAUSIBLE_MIN + 2, op1), ev("finished", MAX_PLAUSIBLE_MIN + 5, op1),
    ]);
    expect(r.steps[0]).toMatchObject({ response_min: MAX_PLAUSIBLE_MIN + 1, anomalous: true });
    expect(r.summary.incomplete).toBe(false);
  });

  it("so a etapa afetada e anomala", () => {
    const r = build([
      ev("created", 0), ev("called", 1, op1), ev("started", 2, op1), ev("forwarded", 5, op1),
      ev("called", 5 + MAX_PLAUSIBLE_MIN + 1, { step: 2, operatorId: 2 }),
    ]);
    expect(r.steps.map((s) => s.anomalous)).toEqual([false, true]);
  });
});

describe("bordas: varios atendimentos na mesma etapa", () => {
  it("reentrada na etapa 1: bruto soma os atendimentos; resposta e do primeiro", () => {
    const r = build([
      ev("created", 0), ev("called", 1, op1), ev("started", 2, op1), ev("forwarded", 5, op1),
      ev("called", 10, { operatorId: 2 }), ev("started", 11, { operatorId: 2 }), ev("finished", 15, { operatorId: 2 }),
    ]);
    expect(r.steps[0]).toMatchObject({ gross_service_min: 7, net_service_min: 7, response_min: 1 });
    expect(r.summary).toMatchObject({ transfers: 1, started_by: { id: 1, name: "Op 1" }, finished_by: { id: 2, name: "Op 2" } });
  });
});

describe("bordas: legado, precisao e imutabilidade", () => {
  it("legado sem called: espera null mas atendimento calculado; sem operador => null", () => {
    const r = build([], { ...ticket, startedAt: at(5), finishedAt: at(15) });
    expect(r.summary).toMatchObject({ source: "legacy", total_wait_min: null, total_service_min: 10, total_elapsed_min: 15, started_by: null, finished_by: null });
  });

  it("legado com fim antes da criacao: tempo total null (nunca negativo)", () => {
    const r = build([], { ...ticket, createdAt: at(20), finishedAt: at(15) });
    expect(r.summary.total_elapsed_min).toBeNull();
  });

  it("arredonda a 2 casas (20s = 0.33 min)", () => {
    const r = build([ev("created", 0), ev("called", 0, { operatorId: 1, occurredAt: new Date(T0 + 20_000) })]);
    expect(r.steps[0].wait_min).toBe(0.33);
    expect(r.events[1].elapsed_since_prev_min).toBe(0.33);
  });

  it("nao altera a lista de entrada e resolve sala nula como null", () => {
    const input = [ev("finished", 9, { operatorId: 1, roomId: 3 }), ev("created", 0)];
    const snapshot = [...input];
    const r = buildTicketTimeline(ticket, input, { ...names, room: () => null });
    expect(input).toEqual(snapshot);
    expect(r.events.map((e) => e.event_type)).toEqual(["created", "finished"]);
    expect(r.events[1]).toMatchObject({ room_id: 3, room_name: null });
    expect(r.steps[0].room_name).toBeNull();
  });
});
