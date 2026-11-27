import { describe, it, expect } from "vitest";
import {
  buildTimeline, operatorTimings, stepWaits, summarize, MAX_PLAUSIBLE_MIN, type TimelineEvent,
} from "./workflowTimings.ts";

const T0 = new Date("2026-10-19T13:00:00Z").getTime();
const at = (min: number) => new Date(T0 + min * 60_000);

let seq = 0;
function ev(ticketId: number, eventType: string, min: number, over: Partial<TimelineEvent> = {}): TimelineEvent {
  seq++;
  return { id: seq, ticketId, workflowId: null, eventType, occurredAt: at(min), operatorId: null, step: 1, ...over };
}
const steps = (events: TimelineEvent[]) => stepWaits(buildTimeline(events));
const ops = (events: TimelineEvent[]) => operatorTimings(buildTimeline(events));

describe("buildTimeline", () => {
  it("agrupa por ticket e ordena por occurredAt, depois id", () => {
    const a = ev(1, "called", 5);
    const b = ev(1, "created", 0);
    const c = ev(1, "started", 5, { id: a.id + 100 });
    const d = ev(2, "created", 1);
    const tl = buildTimeline([c, a, b, d]);
    expect(tl.map((t) => t.ticketId)).toEqual([1, 2]);
    expect(tl[0].events.map((e) => e.eventType)).toEqual(["created", "called", "started"]);
  });
});

describe("summarize", () => {
  it("amostra baixa: p90 null e lowSample; vazio => nulos", () => {
    expect(summarize([1, 2, 3])).toEqual({ count: 3, avg: 2, median: 2, p90: null, lowSample: true });
    expect(summarize([])).toEqual({ count: 0, avg: null, median: null, p90: null, lowSample: true });
  });
  it("5+ amostras: p90 calculado (stats.p90, R-7)", () => {
    const s = summarize([1, 2, 3, 4, 10]);
    expect(s.lowSample).toBe(false);
    expect(s.p90).toBe(7.6);
    expect(s.avg).toBe(4);
  });
});

describe("stepWaits", () => {
  it("etapa única (sem fluxo): created -> 1ª called", () => {
    const r = steps([ev(1, "created", 0), ev(1, "called", 7)]);
    expect(r.items).toEqual([expect.objectContaining({ workflowId: null, stepOrder: 1, count: 1, avg: 7, slowest: false })]);
    expect(r.incompleteTickets).toBe(0);
  });

  it("multi-etapa: etapa 2 entra no forwarded da etapa 1 e sai na 1ª called da etapa 2; slowest na maior média", () => {
    const w = { workflowId: 4 };
    const r = steps([
      ev(1, "created", 0, w), ev(1, "called", 5, w), ev(1, "started", 6, w),
      ev(1, "forwarded", 16, { ...w, step: 1 }), ev(1, "called", 46, { ...w, step: 2 }),
    ]);
    expect(r.items.map((i) => [i.stepOrder, i.avg, i.slowest])).toEqual([[1, 5, false], [2, 30, true]]);
  });

  it("forwarded repetido da mesma etapa: usa o primeiro como entrada", () => {
    const w = { workflowId: 4 };
    const r = steps([
      ev(1, "created", 0, w), ev(1, "called", 1, w),
      ev(1, "forwarded", 10, { ...w, step: 1 }), ev(1, "forwarded", 11, { ...w, step: 1 }),
      ev(1, "called", 20, { ...w, step: 2 }),
    ]);
    expect(r.items.find((i) => i.stepOrder === 2)!.avg).toBe(10);
  });

  it("recalled NÃO conta como saída; só a 1ª called", () => {
    const r = steps([ev(1, "created", 0), ev(1, "recalled", 2), ev(1, "called", 9), ev(1, "called", 30)]);
    expect(r.items[0].avg).toBe(9);
  });

  it("evento ausente: sem called (em espera), sem created ou called de etapa sem forwarded => incompleto e excluído", () => {
    const r = steps([
      ev(1, "created", 0), // ainda em espera
      ev(2, "called", 5), // sem created
      ev(3, "created", 0, { workflowId: 4 }), ev(3, "called", 3, { workflowId: 4 }), ev(3, "called", 20, { workflowId: 4, step: 3 }), // pula etapa
      ev(4, "created", 0), ev(4, "called", 4, { step: null }), // called sem etapa
      ev(5, "created", 0), ev(5, "forwarded", 3, { step: null }),
      ev(6, "created", 0), ev(6, "called", 6),
    ]);
    expect(r.incompleteTickets).toBe(5);
    expect(r.items).toHaveLength(1);
    expect(r.items[0].count).toBe(1);
    expect(r.items[0].avg).toBe(6);
  });

  it("negativo e outlier (> 24h) são descartados e contados", () => {
    const r = steps([
      ev(1, "created", 10), ev(1, "called", 5), // -5
      ev(2, "created", 0), ev(2, "called", MAX_PLAUSIBLE_MIN + 1), // outlier
      ev(3, "created", 0), ev(3, "called", MAX_PLAUSIBLE_MIN), // limite inclusivo: válido
    ]);
    expect(r.discarded).toEqual({ negative: 1, outlier: 1 });
    expect(r.items[0].count).toBe(1);
    expect(r.incompleteTickets).toBe(0);
  });

  it("amostra baixa: p90 null; 5 amostras habilita p90", () => {
    const one = steps([ev(1, "created", 0), ev(1, "called", 4)]);
    expect(one.items[0]).toMatchObject({ lowSample: true, p90: null });
    const five = steps([1, 2, 3, 4, 5].flatMap((i) => [ev(i, "created", 0), ev(i, "called", i)]));
    expect(five.items[0]).toMatchObject({ lowSample: false, count: 5 });
    expect(five.items[0].p90).not.toBeNull();
  });

  it("fluxos distintos ficam em grupos distintos; sem eventos => vazio", () => {
    const r = steps([
      ev(1, "created", 0, { workflowId: 1 }), ev(1, "called", 2, { workflowId: 1 }),
      ev(2, "created", 0, { workflowId: 2 }), ev(2, "called", 8, { workflowId: 2 }),
    ]);
    expect(r.items.map((i) => [i.workflowId, i.slowest])).toEqual([[1, false], [2, true]]);
    expect(steps([]).items).toEqual([]);
  });
});

describe("operatorTimings", () => {
  const base = (t: number, op: number, calledAt: number, startedAt: number, endAt: number, end = "finished") => [
    ev(t, "created", 0), ev(t, "called", calledAt, { operatorId: op }), ev(t, "started", startedAt, { operatorId: op }),
    ev(t, end, endAt, { operatorId: op }),
  ];

  it("resposta (called->started) e atendimento (started->finished) por operador, ordenado do mais lento", () => {
    const r = ops([...base(1, 7, 1, 3, 13), ...base(2, 8, 1, 2, 32)]);
    expect(r.items.map((i) => [i.operatorId, i.response.avg, i.service.avg])).toEqual([[8, 1, 30], [7, 2, 10]]);
    expect(r.incompleteTickets).toBe(0);
  });

  it("forwarded encerra o atendimento; recalled é ignorado; usa a called mais recente", () => {
    const r = ops([
      ev(1, "created", 0), ev(1, "called", 1, { operatorId: 7 }), ev(1, "recalled", 4, { operatorId: 7 }),
      ev(1, "called", 5, { operatorId: 7 }), ev(1, "started", 8, { operatorId: 7 }), ev(1, "forwarded", 18, { operatorId: 7 }),
    ]);
    expect(r.items[0].response.avg).toBe(3);
    expect(r.items[0].service.avg).toBe(10);
  });

  it("paused->resumed é descontado; pausa aberta até o fim também", () => {
    const r = ops([
      ev(1, "created", 0), ev(1, "called", 0, { operatorId: 7 }), ev(1, "started", 1, { operatorId: 7 }),
      ev(1, "paused", 5, { operatorId: 7 }), ev(1, "resumed", 15, { operatorId: 7 }), ev(1, "paused", 16, { operatorId: 7 }),
      ev(1, "paused", 17, { operatorId: 7 }), // pausa duplicada é ignorada
      ev(1, "resumed", 20, { operatorId: 7 }), ev(1, "finished", 31, { operatorId: 7 }),
    ]);
    expect(r.items[0].service.avg).toBe(30 - 10 - 4); // 30min totais menos 10 e 4 de pausa = 16
    const open = ops([
      ev(2, "created", 0), ev(2, "called", 0, { operatorId: 8 }), ev(2, "started", 0, { operatorId: 8 }),
      ev(2, "paused", 10, { operatorId: 8 }), ev(2, "finished", 25, { operatorId: 8 }),
    ]);
    expect(open.items[0].service.avg).toBe(10);
  });

  it("anomalias tornam o ticket incompleto e o excluem inteiro", () => {
    const r = ops([
      ev(1, "created", 0), ev(1, "called", 1, { operatorId: 7 }), ev(1, "started", 2, { operatorId: 7 }), // nunca encerrado
      ev(2, "created", 0), ev(2, "finished", 5, { operatorId: 7 }), // encerrou sem iniciar
      ev(3, "created", 0), ev(3, "started", 5, { operatorId: 7 }), ev(3, "finished", 9, { operatorId: 7 }), // iniciou sem chamar
      ev(4, "created", 0), ev(4, "called", 1), ev(4, "started", 2, { operatorId: null }), // sem operador
      ev(5, "created", 0), ev(5, "called", 1, { operatorId: 7 }), ev(5, "started", 2, { operatorId: 7 }), ev(5, "started", 3, { operatorId: 7 }), // started duplo
    ]);
    expect(r.incompleteTickets).toBe(5);
    expect(r.items).toEqual([]);
  });

  it("chamada sem início (ausente/cancelado) não é anomalia nem gera amostra", () => {
    const r = ops([ev(1, "created", 0), ev(1, "called", 1, { operatorId: 7 }), ev(1, "absent", 5, { operatorId: 7 })]);
    expect(r).toEqual({ items: [], incompleteTickets: 0, discarded: { negative: 0, outlier: 0 } });
  });

  it("outlier descartado e contado; amostra baixa sem p90", () => {
    const r = ops([
      ...base(1, 7, 0, 1, 20), // válido: resposta 1, atendimento 19
      ...base(2, 7, 0, 1, MAX_PLAUSIBLE_MIN + 10), // atendimento outlier
    ]);
    expect(r.discarded).toEqual({ negative: 0, outlier: 1 }); // negativo é impossível após a ordenação por tempo
    expect(r.items[0].response).toMatchObject({ count: 2, avg: 1, lowSample: true, p90: null });
    expect(r.items[0].service).toMatchObject({ count: 1, avg: 19 });
  });

  it("operador sem atendimento válido vai para o fim do ranking", () => {
    const r = ops([...base(1, 7, 0, 1, 2 + MAX_PLAUSIBLE_MIN), ...base(2, 8, 0, 1, 6)]);
    expect(r.items.map((i) => i.operatorId)).toEqual([8, 7]);
    expect(r.items[1].service.avg).toBeNull();
  });
});
