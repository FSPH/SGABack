import { describe, it, expect } from "vitest";
import { buildTicketTimeline, type DetailedTimelineEvent, type TicketTimelineInput, type TimelineNames } from "./ticketTimeline.ts";
import { walkTimeline, MAX_PLAUSIBLE_MIN } from "./workflowTimings.ts";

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

describe("buildTicketTimeline - fluxo simples", () => {
  const r = build([
    ev("created", 0),
    ev("called", 5, { operatorId: 7, roomId: 3 }),
    ev("started", 6, { operatorId: 7, roomId: 3 }),
    ev("finished", 16, { operatorId: 8, roomId: 3 }),
  ]);

  it("calcula espera, resposta, bruto e liquido", () => {
    expect(r.summary).toMatchObject({
      source: "events", total_wait_min: 5, total_service_min: 10, total_paused_min: 0,
      total_elapsed_min: 16, recalls: 0, transfers: 0, steps: 1, incomplete: false,
    });
    expect(r.steps).toHaveLength(1);
    expect(r.steps[0]).toMatchObject({
      step: 1, step_name: "Etapa 1", wait_min: 5, response_min: 1, paused_min: 0,
      gross_service_min: 10, net_service_min: 10, room_name: "Sala 3", anomalous: false,
      entered_at: at(0).toISOString(), called_at: at(5).toISOString(),
      started_at: at(6).toISOString(), ended_at: at(16).toISOString(),
    });
  });

  it("started_by = 1o started; finished_by = operador do finished", () => {
    expect(r.summary.started_by).toEqual({ id: 7, name: "Op 7" });
    expect(r.summary.finished_by).toEqual({ id: 8, name: "Op 8" });
    expect(r.steps[0].start_operator?.id).toBe(7);
    expect(r.steps[0].end_operator?.id).toBe(8);
  });

  it("eventos: elapsed_since_prev, nomes e ids numericos", () => {
    expect(r.ticket_id).toBe(1);
    expect(r.events.map((e) => e.elapsed_since_prev_min)).toEqual([null, 5, 1, 10]);
    expect(r.events[1]).toMatchObject({ event_type: "called", step: 1, step_name: "Etapa 1", room_id: 3, room_name: "Sala 3", operator: { id: 7, name: "Op 7" } });
    expect(typeof r.events[0].id).toBe("number");
  });
});

describe("pausa", () => {
  it("pausa retomada e descontada do liquido", () => {
    const r = build([
      ev("created", 0), ev("called", 1, { operatorId: 1 }), ev("started", 2, { operatorId: 1 }),
      ev("paused", 4), ev("resumed", 7), ev("finished", 12, { operatorId: 1 }),
    ]);
    expect(r.steps[0]).toMatchObject({ gross_service_min: 10, paused_min: 3, net_service_min: 7 });
    expect(r.summary).toMatchObject({ total_paused_min: 3, total_service_min: 7 });
  });

  it("pausa aberta e descontada ate o evento terminal", () => {
    const r = build([
      ev("created", 0), ev("called", 1, { operatorId: 1 }), ev("started", 2, { operatorId: 1 }),
      ev("paused", 5), ev("finished", 10, { operatorId: 1 }),
    ]);
    expect(r.steps[0]).toMatchObject({ paused_min: 5, net_service_min: 3 });
  });

  it("pausa aberta com cancelamento fecha no cancelamento", () => {
    const r = build([
      ev("created", 0), ev("called", 1, { operatorId: 1 }), ev("started", 2, { operatorId: 1 }),
      ev("paused", 4), ev("cancelled", 8, { operatorId: 1, reason: "x" }),
    ]);
    expect(r.steps[0]).toMatchObject({ gross_service_min: 6, paused_min: 4, net_service_min: 2, ended_at: at(8).toISOString() });
  });
});

describe("duas etapas, operadores diferentes e transferencias", () => {
  const r = build([
    ev("created", 0, { step: 1 }),
    ev("called", 2, { step: 1, operatorId: 1 }),
    ev("started", 3, { step: 1, operatorId: 1 }),
    ev("forwarded", 8, { step: 1, operatorId: 1 }),
    ev("called", 20, { step: 2, operatorId: 2 }),
    ev("started", 21, { step: 2, operatorId: 2 }),
    ev("finished", 31, { step: 2, operatorId: 3 }),
  ]);

  it("espera da etapa 2 parte do forwarded da etapa 1", () => {
    expect(r.steps.map((s) => s.wait_min)).toEqual([2, 12]);
    expect(r.steps[1].entered_at).toBe(at(8).toISOString());
  });

  it("operadores por etapa e totais", () => {
    expect(r.steps[0].start_operator?.id).toBe(1);
    expect(r.steps[0].end_operator?.id).toBe(1);
    expect(r.steps[1].start_operator?.id).toBe(2);
    expect(r.steps[1].end_operator?.id).toBe(3);
    expect(r.summary).toMatchObject({
      started_by: { id: 1, name: "Op 1" }, finished_by: { id: 3, name: "Op 3" },
      transfers: 1, steps: 2, total_wait_min: 14, total_service_min: 15, total_elapsed_min: 31, incomplete: false,
    });
  });
});

describe("recall", () => {
  it("recalled nao encerra a espera e e contado; resposta parte da ultima called", () => {
    const r = build([
      ev("created", 0), ev("called", 4, { operatorId: 1 }), ev("recalled", 6, { operatorId: 1 }),
      ev("recalled", 8, { operatorId: 1 }), ev("started", 9, { operatorId: 1 }), ev("finished", 12, { operatorId: 1 }),
    ]);
    expect(r.steps[0]).toMatchObject({ wait_min: 4, recalls: 2, response_min: 5 });
    expect(r.summary.recalls).toBe(2);
  });
});

describe("encerramentos sem atendimento", () => {
  it("ausente: finished_by = operador do absent; sem started", () => {
    const r = build([ev("created", 0), ev("called", 3, { operatorId: 4 }), ev("absent", 5, { operatorId: 4 })]);
    expect(r.summary).toMatchObject({ started_by: null, finished_by: { id: 4, name: "Op 4" }, total_elapsed_min: 5, incomplete: false });
    expect(r.steps[0]).toMatchObject({ started_at: null, ended_at: at(5).toISOString(), net_service_min: null, paused_min: null });
  });

  it("cancelado: finished_by = operador do cancelled", () => {
    const r = build([ev("created", 0), ev("called", 3, { operatorId: 4 }), ev("started", 4, { operatorId: 4 }), ev("cancelled", 9, { operatorId: 5, reason: "motivo" })]);
    expect(r.summary.finished_by?.id).toBe(5);
    expect(r.steps[0]).toMatchObject({ gross_service_min: 5, net_service_min: 5 });
    expect(r.events[3].reason).toBe("motivo");
  });

  it("lost: finished_by null, mesmo com operador no evento", () => {
    const r = build([ev("created", 0), ev("lost", 1500, { operatorId: 9, toStatus: "perdida", reason: "day_rollover" })]);
    expect(r.summary.finished_by).toBeNull();
    expect(r.steps[0].end_operator).toBeNull();
    expect(r.steps[0].ended_at).toBe(at(1500).toISOString());
    expect(r.summary.total_elapsed_min).toBe(1500);
    expect(r.steps[0].wait_min).toBeNull();
  });

  it("novo called depois de absent reabre a senha (sem terminal)", () => {
    const r = build([ev("created", 0), ev("called", 1), ev("absent", 2), ev("called", 3)]);
    expect(r.summary.finished_by).toBeNull();
    expect(r.summary.total_elapsed_min).toBeNull();
    expect(r.steps[0].ended_at).toBeNull();
  });
});

describe("em andamento", () => {
  it("sem terminal: ended_at null, nada calculado ate agora, nao incompleto", () => {
    const r = build([ev("created", 0), ev("called", 2, { operatorId: 1 }), ev("started", 3, { operatorId: 1 }), ev("paused", 5)]);
    expect(r.steps[0]).toMatchObject({ ended_at: null, gross_service_min: null, net_service_min: null, paused_min: 0, wait_min: 2 });
    expect(r.summary).toMatchObject({ total_elapsed_min: null, finished_by: null, incomplete: false, started_by: { id: 1, name: "Op 1" } });
  });
});

describe("tolerancia a dados ruins", () => {
  it("started duplicado: mantem o primeiro e marca incomplete sem lancar", () => {
    const r = build([
      ev("created", 0), ev("called", 1, { operatorId: 1 }), ev("started", 2, { operatorId: 1 }),
      ev("started", 3, { operatorId: 2 }), ev("finished", 6, { operatorId: 1 }),
    ]);
    expect(r.summary.incomplete).toBe(true);
    expect(r.summary.started_by?.id).toBe(1);
    expect(r.steps[0].gross_service_min).toBe(4);
  });

  it("sem created: etapa 1 sem espera e incomplete", () => {
    const r = build([ev("called", 3, { operatorId: 1 }), ev("started", 4, { operatorId: 1 }), ev("finished", 6, { operatorId: 1 })]);
    expect(r.summary.incomplete).toBe(true);
    expect(r.steps[0].wait_min).toBeNull();
    expect(r.steps[0].entered_at).toBeNull();
  });

  it("started sem called ou finished sem started: incomplete", () => {
    expect(build([ev("created", 0), ev("started", 1, { operatorId: 1 }), ev("finished", 2, { operatorId: 1 })]).summary.incomplete).toBe(true);
    expect(build([ev("created", 0), ev("finished", 2, { operatorId: 1 })]).summary.incomplete).toBe(true);
  });

  it("step nulo conta como etapa 1; etapa 2 sem forwarded anterior e incomplete", () => {
    const r = build([ev("created", 0, { step: null }), ev("called", 1, { step: null }), ev("called", 5, { step: 2 })]);
    expect(r.steps.map((s) => s.step)).toEqual([1, 2]);
    expect(r.summary.incomplete).toBe(true);
    expect(r.steps[1].wait_min).toBeNull();
    expect(r.events[0].step_name).toBeNull();
  });
});

describe("ordenacao", () => {
  it("ordena por occurredAt e desempata por id", () => {
    const a = ev("started", 5, { operatorId: 1, id: 900 });
    const b = ev("called", 5, { operatorId: 1, id: 800 });
    const c = ev("created", 0, { id: 1000 });
    const d = ev("finished", 9, { operatorId: 1, id: 1001 });
    const r = build([d, a, c, b]);
    expect(r.events.map((e) => e.event_type)).toEqual(["created", "called", "started", "finished"]);
    expect(r.events[2].elapsed_since_prev_min).toBe(0);
    expect(r.summary.incomplete).toBe(false);
  });
});

describe("anomalias de duracao", () => {
  it("> 24h marca anomalous e mantem o valor", () => {
    const long = build([ev("created", 0), ev("called", 1, { operatorId: 1 }), ev("started", 2, { operatorId: 1 }), ev("finished", MAX_PLAUSIBLE_MIN + 10, { operatorId: 1 })]);
    expect(long.steps[0].anomalous).toBe(true);
    expect(long.steps[0].gross_service_min).toBe(MAX_PLAUSIBLE_MIN + 8);
    expect(long.summary.total_service_min).toBe(MAX_PLAUSIBLE_MIN + 8);
  });

  it("liquido: retomada apos o fim e ignorada; pausa igual ao bruto da 0", () => {
    const neg = build([
      ev("created", 0), ev("called", 1, { operatorId: 1 }), ev("started", 2, { operatorId: 1 }),
      ev("paused", 3), ev("finished", 5, { operatorId: 1 }), ev("resumed", 10),
    ]);
    // pausa aberta ate o finished (2 min) e o resumed posterior e ignorado pela maquina: liquido = 3 - 2
    expect(neg.steps[0].net_service_min).toBe(1);
    const inverted = build([
      ev("created", 0), ev("called", 1, { operatorId: 1 }), ev("started", 2, { operatorId: 1 }),
      ev("paused", 2), ev("resumed", 9), ev("finished", 9, { operatorId: 1 }),
    ]);
    expect(inverted.steps[0].net_service_min).toBe(0);
  });
});

describe("legado e vazio", () => {
  it("sem eventos: source legacy com aproximacoes a partir do ticket", () => {
    const r = build([], { ...ticket, status: "finished", calledAt: at(4), startedAt: at(5), finishedAt: at(15), operatorId: 6 });
    expect(r).toEqual({
      ticket_id: 1,
      summary: {
        source: "legacy", started_by: { id: 6, name: "Op 6" }, finished_by: { id: 6, name: "Op 6" },
        total_wait_min: 4, total_service_min: 10, total_paused_min: null, total_elapsed_min: 15,
        recalls: 0, transfers: 0, steps: 0, incomplete: false,
      },
      steps: [],
      events: [],
    });
  });

  it("legado: finished_by so quando o status indica senha encerrada por operador", () => {
    const withStatus = (status: string | null | undefined) =>
      build([], { ...ticket, status, operatorId: 6 }).summary;
    for (const s of ["finished", "unfit", "absent", "cancelled"]) {
      expect(withStatus(s).finished_by, s).toEqual({ id: 6, name: "Op 6" });
    }
    for (const s of ["perdida", "waiting", "called", "paused", "in_service", null, undefined]) {
      expect(withStatus(s).finished_by, String(s)).toBeNull();
      expect(withStatus(s).started_by).toEqual({ id: 6, name: "Op 6" });
    }
  });

  it("legado sem dados: tudo null; datas invertidas => null", () => {
    const r = build([]);
    expect(r.summary).toMatchObject({ started_by: null, finished_by: null, total_wait_min: null, total_service_min: null, total_elapsed_min: null });
    const inv = build([], { ...ticket, calledAt: at(-5), startedAt: at(9), finishedAt: at(3) });
    expect(inv.summary).toMatchObject({ total_wait_min: null, total_service_min: null });
  });
});

describe("walkTimeline", () => {
  it("e tolerante: nao interrompe nas anomalias e devolve atendimentos abertos", () => {
    const w = walkTimeline([ev("started", 1, { operatorId: 1 }), ev("started", 2, { operatorId: 1 }), ev("paused", 3)]);
    expect(w.anomalous).toBe(true);
    expect(w.spans).toHaveLength(1);
    expect(w.spans[0].end).toBeNull();
    expect(w.spans[0].pausedSince).toEqual(at(3));
  });
});
