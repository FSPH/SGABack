import { describe, it, expect } from "vitest";
import {
  buildTimeline, operatorTimings, stepWaits, summarize, MAX_PLAUSIBLE_MIN, type TimelineEvent,
} from "./workflowTimings.ts";

// Lacunas de QA: valores calculados à mão (minutos) para cada cenário.
const T0 = new Date("2026-10-19T13:00:00Z").getTime();
const at = (min: number) => new Date(T0 + min * 60_000);

let seq = 1000;
function ev(ticketId: number, eventType: string, min: number, over: Partial<TimelineEvent> = {}): TimelineEvent {
  seq++;
  return { id: seq, ticketId, workflowId: null, eventType, occurredAt: at(min), operatorId: null, step: 1, ...over };
}
const steps = (events: TimelineEvent[]) => stepWaits(buildTimeline(events));
const ops = (events: TimelineEvent[]) => operatorTimings(buildTimeline(events));
const W = { workflowId: 4 };
const byStep = (r: ReturnType<typeof steps>, n: number) => r.items.find((i) => i.stepOrder === n)!;

describe("stepWaits: reentrada, repetições e cancelamento", () => {
  it("called repetido na etapa 2 (rechamada como 'called'): vale só a 1ª", () => {
    const r = steps([
      ev(1, "created", 0, W), ev(1, "called", 2, W),
      ev(1, "forwarded", 10, { ...W, step: 1 }),
      ev(1, "called", 14, { ...W, step: 2 }), ev(1, "called", 60, { ...W, step: 2 }),
    ]);
    expect(byStep(r, 1).avg).toBe(2);
    expect(byStep(r, 2).avg).toBe(4);
    expect(r.incompleteTickets).toBe(0);
  });

  it("reentrada na mesma etapa (volta p/ etapa 1 após a 2): a 1ª passagem define a espera; sem amostra duplicada", () => {
    const r = steps([
      ev(1, "created", 0, W), ev(1, "called", 3, W),
      ev(1, "forwarded", 10, { ...W, step: 1 }), ev(1, "called", 15, { ...W, step: 2 }),
      // reentrada: nova called na etapa 1 bem depois
      ev(1, "called", 90, { ...W, step: 1 }),
    ]);
    expect(byStep(r, 1)).toMatchObject({ count: 1, avg: 3 });
    expect(byStep(r, 2)).toMatchObject({ count: 1, avg: 5 });
  });

  it("forwarded repetido da etapa 1 E called repetido da etapa 2: 1º forwarded e 1ª called", () => {
    const r = steps([
      ev(1, "created", 0, W), ev(1, "called", 1, W),
      ev(1, "forwarded", 10, { ...W, step: 1 }), ev(1, "forwarded", 12, { ...W, step: 1 }),
      ev(1, "called", 25, { ...W, step: 2 }), ev(1, "called", 26, { ...W, step: 2 }),
    ]);
    expect(byStep(r, 2)).toMatchObject({ count: 1, avg: 15 });
  });

  it("ticket cancelado/ausente ANTES da 1ª chamada é incompleto (não gera amostra nem 500)", () => {
    const r = steps([
      ev(1, "created", 0), ev(1, "cancelled", 4),
      ev(2, "created", 0), ev(2, "absent", 4),
      ev(3, "created", 0), ev(3, "called", 6),
    ]);
    expect(r.incompleteTickets).toBe(2);
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ count: 1, avg: 6 });
  });

  it("chamado e depois ausente/cancelado: a espera até a chamada continua válida", () => {
    const r = steps([
      ev(1, "created", 0), ev(1, "called", 5), ev(1, "absent", 9),
      ev(2, "created", 0), ev(2, "called", 7), ev(2, "cancelled", 9),
    ]);
    expect(r.incompleteTickets).toBe(0);
    expect(r.items[0]).toMatchObject({ count: 2, avg: 6 });
  });

  it("ticket incompleto não contamina os válidos do mesmo grupo", () => {
    const r = steps([
      ev(1, "created", 0, W), ev(1, "called", 4, W),
      ev(2, "created", 0, W), // em espera
      ev(3, "created", 0, W), ev(3, "called", 8, W),
    ]);
    expect(r.incompleteTickets).toBe(1);
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ count: 2, avg: 6, median: 6 });
  });

  it("eventos fora de ordem de chegada: ordenação por (occurredAt, id) dá o mesmo resultado", () => {
    const ordered = [ev(1, "created", 0), ev(1, "called", 7)];
    const shuffled = [ordered[1], ordered[0]];
    expect(steps(shuffled).items[0].avg).toBe(7);
  });

  it("empate de 'slowest': a 1ª na ordem (fluxo, etapa) vence; uma única etapa nunca é 'slowest'", () => {
    const r = steps([
      ev(1, "created", 0, { workflowId: 1 }), ev(1, "called", 6, { workflowId: 1 }),
      ev(2, "created", 0, { workflowId: 2 }), ev(2, "called", 6, { workflowId: 2 }),
    ]);
    expect(r.items.map((i) => i.slowest)).toEqual([true, false]);
  });

  it("serviço de etapa única (workflowId null) ordena antes dos fluxos", () => {
    const r = steps([
      ev(1, "created", 0, { workflowId: 9 }), ev(1, "called", 1, { workflowId: 9 }),
      ev(2, "created", 0), ev(2, "called", 2),
    ]);
    expect(r.items.map((i) => i.workflowId)).toEqual([null, 9]);
  });

  it("p90 null com 4 amostras e valor exato (R-7) com 5", () => {
    const four = steps([1, 2, 3, 4].flatMap((i) => [ev(i, "created", 0), ev(i, "called", i)]));
    expect(four.items[0]).toMatchObject({ count: 4, avg: 2.5, median: 2.5, p90: null, lowSample: true });
    const five = steps([1, 2, 3, 4, 5].flatMap((i) => [ev(i, "created", 0), ev(i, "called", i)]));
    expect(five.items[0]).toMatchObject({ count: 5, avg: 3, median: 3, p90: 4.6, lowSample: false });
  });
});

describe("operatorTimings: atribuição, pausas e ordenação", () => {
  it("operador diferente entre called, started e finished: tudo vai para o operador do 'started'", () => {
    const r = ops([
      ev(1, "created", 0), ev(1, "called", 1, { operatorId: 7 }),
      ev(1, "started", 4, { operatorId: 8 }), ev(1, "finished", 14, { operatorId: 9 }),
    ]);
    expect(r.items).toHaveLength(1);
    expect(r.items[0].operatorId).toBe(8);
    expect(r.items[0].response.avg).toBe(3);
    expect(r.items[0].service.avg).toBe(10);
    expect(r.items.some((i) => i.operatorId === 7 || i.operatorId === 9)).toBe(false);
  });

  it("pausa aberta no 'forwarded' também é descontada (não só no finished)", () => {
    const r = ops([
      ev(1, "created", 0), ev(1, "called", 0, { operatorId: 7 }), ev(1, "started", 0, { operatorId: 7 }),
      ev(1, "paused", 5, { operatorId: 7 }), ev(1, "forwarded", 15, { operatorId: 7 }),
    ]);
    expect(r.items[0].service.avg).toBe(5);
  });

  it("pausa sem atendimento aberto e 'resumed' sem pausa são ignorados", () => {
    const r = ops([
      ev(1, "created", 0), ev(1, "paused", 1, { operatorId: 7 }), ev(1, "resumed", 2, { operatorId: 7 }),
      ev(1, "called", 3, { operatorId: 7 }), ev(1, "started", 4, { operatorId: 7 }),
      ev(1, "resumed", 6, { operatorId: 7 }), ev(1, "finished", 14, { operatorId: 7 }),
    ]);
    expect(r.incompleteTickets).toBe(0);
    expect(r.items[0].service.avg).toBe(10);
    expect(r.items[0].response.avg).toBe(1);
  });

  it("pausa que cobre todo o atendimento zera o tempo (0, não negativo)", () => {
    const r = ops([
      ev(1, "created", 0), ev(1, "called", 0, { operatorId: 7 }), ev(1, "started", 0, { operatorId: 7 }),
      ev(1, "paused", 0, { operatorId: 7 }), ev(1, "finished", 10, { operatorId: 7 }),
    ]);
    expect(r.items[0].service.avg).toBe(0);
    expect(r.discarded).toEqual({ negative: 0, outlier: 0 });
  });

  it("duas passagens no mesmo ticket (encaminhado e depois atendido por outro): cada operador recebe a sua", () => {
    const r = ops([
      ev(1, "created", 0),
      ev(1, "called", 1, { operatorId: 7 }), ev(1, "started", 2, { operatorId: 7 }), ev(1, "forwarded", 12, { operatorId: 7 }),
      ev(1, "called", 20, { operatorId: 8, step: 2 }), ev(1, "started", 25, { operatorId: 8, step: 2 }), ev(1, "finished", 55, { operatorId: 8, step: 2 }),
    ]);
    const m = new Map(r.items.map((i) => [i.operatorId, i]));
    expect([m.get(7)!.response.avg, m.get(7)!.service.avg]).toEqual([1, 10]);
    expect([m.get(8)!.response.avg, m.get(8)!.service.avg]).toEqual([5, 30]);
  });

  it("reentrada do MESMO operador acumula amostras (count 2, média exata)", () => {
    const r = ops([
      ev(1, "created", 0),
      ev(1, "called", 1, { operatorId: 7 }), ev(1, "started", 2, { operatorId: 7 }), ev(1, "forwarded", 12, { operatorId: 7 }),
      ev(1, "called", 20, { operatorId: 7 }), ev(1, "started", 24, { operatorId: 7 }), ev(1, "finished", 44, { operatorId: 7 }),
    ]);
    expect(r.items[0].service).toMatchObject({ count: 2, avg: 15 });
    expect(r.items[0].response).toMatchObject({ count: 2, avg: 2.5 });
  });

  it("ticket anômalo não contamina tickets válidos (mistura)", () => {
    const r = ops([
      ev(1, "created", 0), ev(1, "called", 0, { operatorId: 7 }), ev(1, "started", 1, { operatorId: 7 }), ev(1, "finished", 11, { operatorId: 7 }),
      ev(2, "created", 0), ev(2, "called", 0, { operatorId: 7 }), ev(2, "started", 1, { operatorId: 7 }), // aberto: incompleto
    ]);
    expect(r.incompleteTickets).toBe(1);
    expect(r.items[0].service).toMatchObject({ count: 1, avg: 10 });
  });

  it("limite de 24h é inclusivo no atendimento; 24h+1min é outlier", () => {
    const ok = ops([
      ev(1, "created", 0), ev(1, "called", 0, { operatorId: 7 }), ev(1, "started", 0, { operatorId: 7 }),
      ev(1, "finished", MAX_PLAUSIBLE_MIN, { operatorId: 7 }),
    ]);
    expect(ok.items[0].service).toMatchObject({ count: 1, avg: MAX_PLAUSIBLE_MIN });
    expect(ok.discarded.outlier).toBe(0);
    const bad = ops([
      ev(2, "created", 0), ev(2, "called", 0, { operatorId: 7 }), ev(2, "started", 0, { operatorId: 7 }),
      ev(2, "finished", MAX_PLAUSIBLE_MIN + 1, { operatorId: 7 }),
    ]);
    expect(bad.discarded.outlier).toBe(1);
    expect(bad.items[0].service.count).toBe(0);
  });

  it("p90 null com 4 amostras de atendimento; 5 amostras => p90 exato 4.6", () => {
    const mk = (n: number) => ops(Array.from({ length: n }, (_, i) => i + 1).flatMap((d) => [
      ev(d, "created", 0), ev(d, "called", 0, { operatorId: 7 }), ev(d, "started", 0, { operatorId: 7 }), ev(d, "finished", d, { operatorId: 7 }),
    ]));
    expect(mk(4).items[0].service).toMatchObject({ count: 4, avg: 2.5, p90: null, lowSample: true });
    expect(mk(5).items[0].service).toMatchObject({ count: 5, avg: 3, p90: 4.6, lowSample: false });
  });

  it("ranking: empate no atendimento médio desempata por operatorId crescente; sem amostra válida (null) por último", () => {
    const t = (id: number, op: number, dur: number) => [
      ev(id, "created", 0), ev(id, "called", 0, { operatorId: op }), ev(id, "started", 0, { operatorId: op }), ev(id, "finished", dur, { operatorId: op }),
    ];
    const r = ops([...t(1, 9, 10), ...t(2, 3, 10), ...t(3, 5, 20), ...t(4, 2, MAX_PLAUSIBLE_MIN + 5)]);
    expect(r.items.map((i) => i.operatorId)).toEqual([5, 3, 9, 2]);
    expect(r.items[3].service).toMatchObject({ count: 0, avg: null, p90: null });
  });

  it("started e called no mesmo instante: desempata por id (called antes) e não é incompleto", () => {
    const c = ev(1, "called", 5, { operatorId: 7 });
    const s = ev(1, "started", 5, { operatorId: 7 });
    const f = ev(1, "finished", 9, { operatorId: 7 });
    const r = ops([f, s, c, ev(1, "created", 0)]);
    expect(r.incompleteTickets).toBe(0);
    expect(r.items[0].response.avg).toBe(0);
    expect(r.items[0].service.avg).toBe(4);
  });

  it("sem eventos: vazio", () => {
    expect(ops([])).toEqual({ items: [], incompleteTickets: 0, discarded: { negative: 0, outlier: 0 } });
  });
});

describe("summarize: arredondamento", () => {
  it("arredonda a 1 casa", () => {
    expect(summarize([1, 1, 2])).toMatchObject({ avg: 1.3, median: 1 });
  });
});
