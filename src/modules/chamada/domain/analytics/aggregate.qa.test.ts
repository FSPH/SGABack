import { describe, it, expect } from "vitest";
import { computeKpis, computeTimeseries } from "./aggregate.ts";
import {
  evaluateSla, makeResolver, resolveTarget, slaDistribution, slaWorstItems, type CohortRow, type TargetConfig,
} from "./sla.ts";
import { AnalyticsService } from "../../application/AnalyticsService.ts";

// Testes de QA adicionais: valores conferidos à mão e bordas da spec.
const T0 = new Date("2026-10-19T13:00:00Z");
const NOW = new Date("2026-10-19T20:00:00Z");
const at = (min: number) => new Date(T0.getTime() + min * 60_000);
let seq = 1000;
const row = (over: Partial<CohortRow> = {}): CohortRow => ({
  id: ++seq, ticketNumber: `Q${seq}`, serviceId: 1, serviceName: "S", serviceSlaMinutes: null, unitId: 1, isPriority: false,
  status: "finished", createdAt: T0, firstCalledAt: at(10), startedAt: at(12), finishedAt: at(22),
  workflowId: null, currentStep: 1, hasEvents: true, ...over,
});
const cfg = (over: Partial<TargetConfig> = {}): TargetConfig => ({ defaultWaitMinutes: 15, overrides: [], ...over });
const kpi = (r: ReturnType<typeof computeKpis>, k: string) => r.kpis.find((x) => x.key === k)!;
const TZ = "America/Sao_Paulo";

describe("QA: conjunto de 10 esperas conferido à mão", () => {
  const rows = [2, 4, 6, 8, 10, 12, 14, 16, 18, 20].map((w) => row({ firstCalledAt: at(w) }));
  const r = computeKpis(rows, makeResolver(cfg()), NOW);

  it("média 11, mediana 11, P90 18,2 (h=8,1), P95 19,1 (h=8,55), máx 20", () => {
    expect(kpi(r, "wait_avg").value).toBe(11);
    expect(kpi(r, "wait_median").value).toBe(11);
    expect(kpi(r, "wait_p90").value).toBe(18.2);
    expect(kpi(r, "wait_p95").value).toBe(19.1);
    expect(kpi(r, "wait_max").value).toBe(20);
  });

  it("SLA meta 15 inclusiva: 7 dentro (2..14), 3 fora, 70%", () => {
    expect(kpi(r, "sla_within_count").value).toBe(7);
    expect(kpi(r, "sla_breached_count").value).toBe(3);
    expect(kpi(r, "sla_within_pct").value).toBe(70);
  });
});

describe("QA: descartes e multi-etapa", () => {
  it("2 esperas negativas => discarded.negative = 2 exato, fora do SLA e da média", () => {
    const rs = [row({ firstCalledAt: at(-3) }), row({ firstCalledAt: at(-1) }), row({ firstCalledAt: at(6) })];
    const r = computeKpis(rs, makeResolver(cfg()), NOW);
    expect(r.discarded).toEqual({ negative: 2, nullValues: 0 });
    expect(kpi(r, "wait_avg").value).toBe(6);
    expect(kpi(r, "sla_within_count").value).toBe(1);
    expect(kpi(r, "sla_breached_count").value).toBe(0);
  });

  it("multi-etapa sem eventos aguardando não conta em waitingBeyondTarget nem notCalled", () => {
    const m = row({
      status: "waiting", workflowId: 3, currentStep: 2, hasEvents: false, firstCalledAt: null, startedAt: null, finishedAt: null,
      createdAt: new Date(NOW.getTime() - 120 * 60_000),
    });
    const ev = evaluateSla([m], makeResolver(cfg()), NOW);
    expect(ev).toMatchObject({ excludedMultiStep: 1, notCalled: 0, waitingBeyondTarget: 0 });
    expect(ev.items).toHaveLength(0);
  });

  it("multi-etapa na etapa 1 (current_step=1) sem eventos NÃO é excluída", () => {
    const m = row({ workflowId: 3, currentStep: 1, hasEvents: false, firstCalledAt: at(5) });
    expect(evaluateSla([m], makeResolver(cfg()), NOW).items).toHaveLength(1);
  });

  it("tudo excluído/sem chamada => esperas sem_dados (nunca 0)", () => {
    const r = computeKpis([row({ workflowId: 3, currentStep: 3, hasEvents: false })], makeResolver(cfg()), NOW);
    expect(kpi(r, "wait_avg")).toMatchObject({ value: null, status: "sem_dados" });
    expect(kpi(r, "sla_within_pct")).toMatchObject({ value: null, status: "sem_dados" });
    expect(r.excludedMultiStep).toBe(1);
  });
});

describe("QA: metas", () => {
  const base = { serviceId: 1, unitId: 1, isPriority: false, serviceSlaMinutes: null };
  it("Service.slaMinutes <= 0 é ignorado (cai no padrão)", () => {
    expect(resolveTarget(cfg({ defaultWaitMinutes: 40 }), { ...base, serviceSlaMinutes: 0 })).toBe(40);
  });
  it("override de serviço de OUTRO serviço/unidade/prioridade não vaza", () => {
    const c = cfg({ defaultWaitMinutes: null, overrides: [{ serviceId: 2, waitMinutes: 5 }, { serviceId: 1, unitId: 9, waitMinutes: 6 }, { serviceId: 1, priority: "priority", waitMinutes: 7 }] });
    expect(resolveTarget(c, base)).toBeNull();
  });
  it("DIVERGÊNCIA da spec (documentada): override global de prioridade perde para Service.slaMinutes e vence o padrão", () => {
    const c = cfg({ defaultWaitMinutes: 60, overrides: [{ priority: "priority", waitMinutes: 8 }] });
    expect(resolveTarget(c, { ...base, isPriority: true, serviceSlaMinutes: 30 })).toBe(30);
    expect(resolveTarget(c, { ...base, isPriority: true })).toBe(8);
    expect(resolveTarget(c, base)).toBe(60);
  });
});

describe("QA: distribuição, piores e ordenação", () => {
  it("fronteiras exatas 50% e 100% e 150% são inclusivas no balde inferior", () => {
    const mk = (w: number) => row({ firstCalledAt: at(w) });
    const ev = evaluateSla([mk(7.5), mk(15), mk(22.5), mk(30), mk(30.01)], makeResolver(cfg()), NOW);
    expect(slaDistribution(ev.items).map((d) => d.count)).toEqual([1, 1, 1, 1, 1]);
  });
  it("piores: maior excesso primeiro, desempate por id; só violações; sem campos de PII", () => {
    const a = row({ firstCalledAt: at(20) });
    const b = row({ firstCalledAt: at(20) });
    const c = row({ firstCalledAt: at(40) });
    const ok = row({ firstCalledAt: at(15) });
    const w = slaWorstItems(evaluateSla([a, b, ok, c], makeResolver(cfg()), NOW).items);
    expect(w.map((x) => x.ticketId)).toEqual([c.id, a.id, b.id]);
    expect(w.map((x) => x.excessMinutes)).toEqual([25, 5, 5]);
    expect(Object.keys(w[0]).sort()).toEqual(
      ["calledAt", "createdAt", "excessMinutes", "isPriority", "serviceName", "targetMinutes", "ticketId", "ticketNumber", "waitMinutes"]
    );
  });
});

describe("QA: fuso 23:30 BRT em semana e mês", () => {
  const resolve = makeResolver(cfg());
  it("domingo 23:30 BRT (02:30Z de segunda) fica na semana que começa na segunda ANTERIOR", () => {
    const rs = [row({ createdAt: new Date("2026-10-26T02:30:00Z") })]; // dom 25/10 23:30 BRT
    const pts = computeTimeseries(rs, "week", "2026-10-19", "2026-10-26", TZ, resolve, NOW);
    expect(pts.map((p) => [p.bucket, p.issued])).toEqual([["2026-10-19", 1], ["2026-10-26", 0]]);
  });
  it("último dia do mês 23:30 BRT (02:30Z do dia 1) fica no mês anterior", () => {
    const rs = [row({ createdAt: new Date("2026-11-01T02:30:00Z") })]; // 31/10 23:30 BRT
    const pts = computeTimeseries(rs, "month", "2026-10-01", "2026-11-30", TZ, resolve, NOW);
    expect(pts.map((p) => [p.bucket, p.issued])).toEqual([["2026-10-01", 1], ["2026-11-01", 0]]);
  });
  it("série: concluídas/canceladas/perdidas/ausentes por categoria somam as emitidas encerradas", () => {
    const rs = [row({ status: "finished" }), row({ status: "cancelled" }), row({ status: "absent" }), row({ status: "perdido" }), row({ status: "unfit" }), row({ status: "waiting" })];
    const [p] = computeTimeseries(rs, "day", "2026-10-19", "2026-10-19", TZ, resolve, NOW);
    expect([p.issued, p.finished, p.cancelled, p.absent, p.lost]).toEqual([6, 1, 1, 1, 1]);
  });
});

describe("QA: demanda (AnalyticsService.buildDemand)", () => {
  it("avgByDow = total / ocorrências do dia no período; dia sem ocorrência => null; pico", () => {
    // 2026-10-19 (segunda) a 2026-10-21 (quarta): seg, ter, qua 1x cada
    const d = AnalyticsService.buildDemand(
      [{ dow: 1, hour: 9, count: 4 }, { dow: 1, hour: 10, count: 2 }, { dow: 3, hour: 9, count: 1 }], "2026-10-19", "2026-10-21"
    );
    expect(d.cells).toHaveLength(168);
    expect(d.totalsByDow[1]).toBe(6);
    expect(d.totalsByHour[9]).toBe(5);
    expect(d.avgByDow[1]).toBe(6);
    expect(d.avgByDow[0]).toBeNull();
    expect(d.peak).toEqual({ dow: 1, hour: 9, count: 4 });
    expect(d.max).toBe(4);
  });
  it("dois domingos no período dividem o total por 2", () => {
    const d = AnalyticsService.buildDemand([{ dow: 0, hour: 8, count: 5 }], "2026-10-18", "2026-10-25");
    expect(d.avgByDow[0]).toBe(2.5);
  });
});
