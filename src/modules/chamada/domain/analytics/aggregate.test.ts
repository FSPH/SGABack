import { describe, it, expect } from "vitest";
import { computeKpis, computeTimeseries, countByCategory, withComparison } from "./aggregate.ts";
import {
  categorize, CLOSED_CATEGORIES, evaluateSla, makeResolver, resolveTarget, slaByService, slaByUnit, slaDistribution, slaEvolution,
  slaWorstItems, slaWorstItemsForScreen, type CohortRow, type TargetConfig,
} from "./sla.ts";

const T0 = new Date("2026-10-19T13:00:00Z"); // 10:00 BRT
const NOW = new Date("2026-10-19T20:00:00Z");
const at = (min: number) => new Date(T0.getTime() + min * 60_000);

let seq = 0;
function row(over: Partial<CohortRow> = {}): CohortRow {
  seq++;
  return {
    id: seq, ticketNumber: `A${seq}`, serviceId: 1, serviceName: "Consulta", serviceSlaMinutes: null, unitId: 1,
    isPriority: false, status: "finished", createdAt: T0, firstCalledAt: at(10), startedAt: at(12), finishedAt: at(22),
    workflowId: null, currentStep: 1, hasEvents: true, ...over,
  };
}

const cfg = (over: Partial<TargetConfig> = {}): TargetConfig => ({ defaultWaitMinutes: 15, overrides: [], ...over });
const kpi = (r: ReturnType<typeof computeKpis>, key: string) => r.kpis.find((k) => k.key === key)!;
const compute = (rows: CohortRow[], c = cfg()) => computeKpis(rows, makeResolver(c), NOW);

describe("start_wait_avg", () => {
  it("usa o 1º evento 'started' (firstStartedAt) em vez de tickets.started_at sobrescrito", () => {
    const r = compute([row({ firstStartedAt: at(5), startedAt: at(50) })]);
    expect(kpi(r, "start_wait_avg").value).toBe(5);
  });

  it("sem evento: fallback para startedAt", () => {
    const r = compute([row({ startedAt: at(12) })]);
    expect(kpi(r, "start_wait_avg").value).toBe(12);
  });
});

describe("categorias de status", () => {
  const all = ["waiting", "called", "in_service", "paused", "finished", "cancelled", "absent", "perdida", "perdido", "unfit", "xyz"];

  it("mapeia cada status; perdida/perdido são a mesma categoria; desconhecido => outros", () => {
    expect(categorize("perdido")).toBe("perdida");
    expect(categorize("perdida")).toBe("perdida");
    expect(categorize("xyz")).toBe("outros");
    expect(categorize("paused")).toBe("em_atendimento");
  });

  it("invariante: soma das categorias = emitidas (e encerradas = soma das 5 encerradas)", () => {
    const rows = all.map((status) => row({ status }));
    const counts = countByCategory(rows);
    expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(rows.length);
    const r = compute(rows);
    const sum = ["count_pending", "count_in_service", "count_finished", "count_cancelled", "count_absent", "count_lost", "count_unfit", "count_other"]
      .reduce((s, k) => s + kpi(r, k).value!, 0);
    expect(sum).toBe(kpi(r, "tickets_emitidos").value);
    expect(CLOSED_CATEGORIES.reduce((s, c) => s + counts[c], 0)).toBe(6); // finished, cancelled, absent, perdida x2, unfit
  });
});

describe("KPIs", () => {
  it("taxas usam ENCERRADAS no denominador; sobre emitidas é secundária; pendentes ficam fora", () => {
    const rows = [
      row({ status: "finished" }), row({ status: "finished" }), row({ status: "cancelled" }), row({ status: "absent" }),
      row({ status: "waiting", firstCalledAt: null, startedAt: null, finishedAt: null }),
      row({ status: "in_service", finishedAt: null }),
    ];
    const r = compute(rows);
    expect(kpi(r, "finish_rate_closed").value).toBe(50); // 2/4
    expect(kpi(r, "cancel_rate_closed").value).toBe(25);
    expect(kpi(r, "absent_rate_closed").value).toBe(25);
    expect(kpi(r, "finish_rate_issued").value).toBeCloseTo(33.3, 1); // 2/6
    expect(kpi(r, "count_pending").value).toBe(1);
    expect(kpi(r, "count_in_service").value).toBe(1);
    expect(kpi(r, "waiting_now").value).toBe(1);
  });

  it("cancelado e não comparecimento são contados separadamente", () => {
    const r = compute([row({ status: "cancelled" }), row({ status: "absent" }), row({ status: "absent" })]);
    expect(kpi(r, "count_cancelled").value).toBe(1);
    expect(kpi(r, "count_absent").value).toBe(2);
  });

  it("denominador 0 => taxa null/sem_dados com motivo (nunca 0 enganoso)", () => {
    const r = compute([row({ status: "waiting", firstCalledAt: null, startedAt: null, finishedAt: null })]);
    const k = kpi(r, "finish_rate_closed");
    expect(k.value).toBeNull();
    expect(k.status).toBe("sem_dados");
    expect(k.reason).toBeTruthy();
    expect(kpi(r, "wait_avg").value).toBeNull();
    expect(compute([]).kpis.find((x) => x.key === "tickets_emitidos")!.value).toBe(0);
  });

  it("espera: média/mediana/P90 com amostra mínima; P90 sem_dados com n<5", () => {
    const waits = [1, 2, 3, 4, 5];
    const rows = waits.map((w) => row({ firstCalledAt: at(w) }));
    const r = compute(rows);
    expect(kpi(r, "wait_avg").value).toBe(3);
    expect(kpi(r, "wait_median").value).toBe(3);
    expect(kpi(r, "wait_p90").value).toBe(4.6);
    expect(kpi(r, "wait_max").value).toBe(5);
    expect(kpi(r, "wait_avg").sampleSize).toBe(5);

    const few = compute(rows.slice(0, 3));
    expect(kpi(few, "wait_p90").status).toBe("sem_dados");
    expect(kpi(few, "wait_p90").reason).toMatch(/Amostra insuficiente/);
    expect(kpi(few, "wait_avg").value).toBe(2);
  });

  it("espera usa a PRIMEIRA chamada (evento): rechamadas posteriores não alteram a espera", () => {
    // firstCalledAt já vem do MIN dos eventos 'called'; a rechamada (called_at do ticket) é ignorada
    const r = compute([row({ firstCalledAt: at(5), hasEvents: true })]);
    expect(kpi(r, "wait_avg").value).toBe(5);
  });

  it("duração negativa é descartada e contada; 0 é válida", () => {
    const r = compute([row({ firstCalledAt: at(-3) }), row({ firstCalledAt: at(0) }), row({ firstCalledAt: at(4) })]);
    expect(kpi(r, "wait_avg").value).toBe(2);
    expect(r.discarded.negative).toBeGreaterThanOrEqual(1);
  });

  it("atendimento: só finished; senha em pausa não entra no tempo de atendimento e conta como em atendimento", () => {
    const r = compute([
      row({ status: "finished", startedAt: at(10), finishedAt: at(30) }),
      row({ status: "paused", startedAt: at(10), finishedAt: null }),
      row({ status: "cancelled", startedAt: at(10), finishedAt: at(100) }),
    ]);
    expect(kpi(r, "service_avg").value).toBe(20);
    expect(kpi(r, "service_avg").sampleSize).toBe(1);
    expect(kpi(r, "count_in_service").value).toBe(1);
  });

  it("multi-etapa SEM eventos é excluída de espera/SLA e contada; COM eventos entra", () => {
    const multiNoEvents = row({ workflowId: 7, currentStep: 2, hasEvents: false, firstCalledAt: at(999) });
    const multiWithEvents = row({ workflowId: 7, currentStep: 2, hasEvents: true, firstCalledAt: at(6) });
    const single = row({ firstCalledAt: at(4) });
    const r = compute([multiNoEvents, multiWithEvents, single]);
    expect(r.excludedMultiStep).toBe(1);
    expect(kpi(r, "wait_avg").value).toBe(5);
    expect(kpi(r, "sla_within_count").value).toBe(2);
  });

  it("indisponíveis: rating/retorno/utilização", () => {
    const r = compute([row()]);
    for (const k of ["rating_avg", "return_rate", "operator_utilization"]) {
      expect(kpi(r, k).status).toBe("indisponivel");
      expect(kpi(r, k).value).toBeNull();
      expect(kpi(r, k).reason).toBeTruthy();
    }
  });

  it("todo KPI carrega fórmula do catálogo", () => {
    for (const k of compute([row()]).kpis) expect(k.formula.length).toBeGreaterThan(5);
  });
});

describe("comparação com período anterior", () => {
  it("variação relativa %, pontos percentuais para taxas, null quando anterior 0/null", () => {
    const cur = compute([row({ status: "finished" }), row({ status: "finished" }), row({ status: "cancelled" })]).kpis;
    const prev = compute([row({ status: "finished" }), row({ status: "cancelled" })]).kpis;
    const out = withComparison(cur, prev);
    const by = (k: string) => out.find((x) => x.key === k)!;
    expect(by("tickets_emitidos").previous).toBe(2);
    expect(by("tickets_emitidos").variationPct).toBe(50);
    expect(by("finish_rate_closed").variationPct).toBeCloseTo(16.7, 1); // 66,7 - 50 p.p.
    const zeroPrev = withComparison(compute([row()]).kpis, compute([]).kpis);
    expect(zeroPrev.find((x) => x.key === "tickets_emitidos")!.variationPct).toBeNull();
    expect(zeroPrev.find((x) => x.key === "rating_avg")!.variationPct).toBeUndefined();
  });
});

describe("metas de SLA", () => {
  const base = { serviceId: 1, unitId: 1, isPriority: true, serviceSlaMinutes: null };

  it("precedência: serviço+unidade+prioridade > serviço+prioridade > serviço > Service.slaMinutes > padrão > sem meta", () => {
    const c = cfg({
      defaultWaitMinutes: 60,
      overrides: [
        { serviceId: 1, waitMinutes: 20 },
        { serviceId: 1, priority: "priority", waitMinutes: 10 },
        { serviceId: 1, unitId: 1, priority: "priority", waitMinutes: 5 },
      ],
    });
    expect(resolveTarget(c, base)).toBe(5);
    expect(resolveTarget(c, { ...base, unitId: 2 })).toBe(10);
    expect(resolveTarget(c, { ...base, unitId: 2, isPriority: false })).toBe(20);
    expect(resolveTarget(c, { ...base, serviceId: 2, serviceSlaMinutes: 30 })).toBe(30);
    expect(resolveTarget(c, { ...base, serviceId: 2 })).toBe(60);
    expect(resolveTarget(cfg({ defaultWaitMinutes: null }), base)).toBeNull();
  });

  it("limite inclusivo: espera == meta cumpre; acima viola", () => {
    const ev = evaluateSla([row({ firstCalledAt: at(15) }), row({ firstCalledAt: at(15.01) })], makeResolver(cfg()), NOW);
    expect(ev.items.map((i) => i.within)).toEqual([true, false]);
  });

  it("sem meta fica fora do denominador e é contado; não chamada é contada; waitingBeyondTarget", () => {
    const rows = [
      row({ firstCalledAt: at(5) }),
      row({ serviceId: 9 }), // sem meta
      row({ status: "waiting", firstCalledAt: null, createdAt: new Date(NOW.getTime() - 30 * 60_000), startedAt: null, finishedAt: null }),
    ];
    const resolver = makeResolver(cfg({ defaultWaitMinutes: null, overrides: [{ serviceId: 1, waitMinutes: 15 }] }));
    const ev = evaluateSla(rows, resolver, NOW);
    expect(ev.items).toHaveLength(1);
    expect(ev.withoutTarget).toBe(1);
    expect(ev.notCalled).toBe(1);
    expect(ev.waitingBeyondTarget).toBe(1);
    const r = computeKpis(rows, resolver, NOW);
    expect(kpi(r, "sla_within_pct").value).toBe(100);
    expect(kpi(r, "waiting_beyond_target").value).toBe(1);
  });

  it("sem nenhuma avaliada: sla_within_pct sem_dados", () => {
    const r = compute([row({ firstCalledAt: null, status: "cancelled" })]);
    expect(kpi(r, "sla_within_pct").status).toBe("sem_dados");
  });

  it("agrupamentos, distribuição relativa à meta, piores casos (sem PII) e evolução", () => {
    const rows = [row({ firstCalledAt: at(5) }), row({ firstCalledAt: at(30) }), row({ firstCalledAt: at(45), serviceId: 2, serviceName: "Exame" })];
    const ev = evaluateSla(rows, makeResolver(cfg()), NOW);
    expect(slaByService(ev.items).map((g) => [g.name, g.within, g.breached])).toEqual([["Consulta", 1, 1], ["Exame", 0, 1]]);
    expect(slaDistribution(ev.items).map((d) => d.count)).toEqual([1, 0, 0, 1, 1]); // 5/15; 30/15=2 (inclusivo => 150-200%); 45/15=3
    const worst = slaWorstItems(ev.items);
    expect(worst[0].excessMinutes).toBe(30);
    // slaWorstItems (usado pelo CSV) nunca carrega customerName.
    expect(Object.keys(worst[0])).not.toContain("customerName");
    const evo = slaEvolution(ev.items, "day", "2026-10-18", "2026-10-20", "America/Sao_Paulo");
    expect(evo.map((e) => e.evaluated)).toEqual([0, 3, 0]);
    expect(evo[0].withinPct).toBeNull();
  });
});

describe("agrupamentos de SLA em percentual 0..100 e nome da unidade", () => {
  // 1000 avaliadas na unidade 1 / serviço 1: 426 dentro (espera 5) e 574 fora (espera 30), meta 15.
  const rows = () => Array.from({ length: 1000 }, (_, i) =>
    row({ firstCalledAt: at(i < 426 ? 5 : 30), unitName: "Unidade Centro" }));

  it("byService/byUnit/evolução: 426/1000 -> 42,6 (não a fração 0,426)", () => {
    const ev = evaluateSla(rows(), makeResolver(cfg()), NOW);
    expect(slaByService(ev.items)[0]).toMatchObject({ evaluated: 1000, within: 426, breached: 574, withinPct: 42.6 });
    expect(slaByUnit(ev.items)[0]).toMatchObject({ evaluated: 1000, within: 426, withinPct: 42.6 });
    const evo = slaEvolution(ev.items, "day", "2026-10-19", "2026-10-19", "America/Sao_Paulo");
    expect(evo).toEqual([{ bucket: "2026-10-19", evaluated: 1000, withinPct: 42.6 }]);
  });

  it("byUnit usa o nome real da unidade quando presente; fallback 'Unidade #id' quando ausente", () => {
    const ev = evaluateSla([
      row({ firstCalledAt: at(5), unitId: 1, unitName: "Unidade Centro" }),
      row({ firstCalledAt: at(5), unitId: 7, unitName: null }),
      row({ firstCalledAt: at(5), unitId: 8 }),
    ], makeResolver(cfg()), NOW);
    expect(slaByUnit(ev.items).map((g) => [g.id, g.name])).toEqual([[7, "Unidade #7"], [8, "Unidade #8"], [1, "Unidade Centro"]]);
  });
});

describe("nome do cliente (PII) só na tela", () => {
  const named = () => evaluateSla([
    row({ firstCalledAt: at(45), customerName: "Maria Secreta" }),
    row({ firstCalledAt: at(30), customerName: null }),
    row({ firstCalledAt: at(40) }), // sem a propriedade
  ], makeResolver(cfg()), NOW);

  it("slaWorstItemsForScreen acrescenta customerName (null se vazio) mantendo ordem/valores de slaWorstItems", () => {
    const ev = named();
    const screen = slaWorstItemsForScreen(ev.items);
    expect(screen.map((w) => w.customerName)).toEqual(["Maria Secreta", null, null]);
    expect(screen.map(({ customerName: _c, ...rest }) => rest)).toEqual(slaWorstItems(ev.items));
  });

  it("o CSV (slaWorstItems) não vaza o nome do cliente", () => {
    const worst = slaWorstItems(named().items);
    expect(JSON.stringify(worst)).not.toContain("Maria Secreta");
    for (const w of worst) expect(Object.keys(w)).not.toContain("customerName");
  });
});

describe("série temporal", () => {
  it("preenche buckets vazios, agrupa por dia LOCAL (23:30 BRT fica no dia anterior)", () => {
    const rows = [
      row({ createdAt: new Date("2026-10-20T02:30:00Z"), firstCalledAt: new Date("2026-10-20T02:40:00Z") }), // 19/10 23:30 BRT
      row({ createdAt: new Date("2026-10-20T13:00:00Z"), firstCalledAt: new Date("2026-10-20T13:10:00Z") }), // 20/10
    ];
    const pts = computeTimeseries(rows, "day", "2026-10-18", "2026-10-21", "America/Sao_Paulo", makeResolver(cfg()), NOW);
    expect(pts.map((p) => p.bucket)).toEqual(["2026-10-18", "2026-10-19", "2026-10-20", "2026-10-21"]);
    expect(pts.map((p) => p.issued)).toEqual([0, 1, 1, 0]);
    expect(pts[0].waitAvg).toBeNull();
    expect(pts[1].waitAvg).toBe(10);
    expect(pts[1].slaWithinPct).toBe(100);
    expect(pts[0].slaWithinPct).toBeNull();
  });

  it("semana e mês agregam", () => {
    const rows = [row({ createdAt: new Date("2026-10-19T13:00:00Z") }), row({ createdAt: new Date("2026-10-25T13:00:00Z") })];
    const pts = computeTimeseries(rows, "week", "2026-10-19", "2026-10-26", "America/Sao_Paulo", makeResolver(cfg()), NOW);
    expect(pts.map((p) => p.issued)).toEqual([2, 0]);
    const m = computeTimeseries(rows, "month", "2026-10-01", "2026-10-31", "America/Sao_Paulo", makeResolver(cfg()), NOW);
    expect(m).toHaveLength(1);
    expect(m[0].issued).toBe(2);
  });
});
