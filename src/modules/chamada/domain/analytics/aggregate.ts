import { KPI_BY_KEY, KPI_DEFINITIONS, type KpiPolarity, type KpiUnit } from "./kpiDefinitions.ts";
import { bucketKey, bucketsBetween, localParts, type Granularity } from "./filters.ts";
import { max, mean, median, p90, p95, rate, round, sanitizeDurations, MIN_PERCENTILE_SAMPLE } from "./stats.ts";
import {
  CLOSED_CATEGORIES, categorize, evaluateSla, isMultiStepExcluded, waitMinutes,
  type CohortRow, type StatusCategory, type TargetResolver,
} from "./sla.ts";

/** Agregação pura da coorte (KPIs e série temporal). Sem hono/prisma. */

export type KpiStatus = "ok" | "sem_dados" | "indisponivel";

export interface Kpi {
  key: string;
  label: string;
  unit: KpiUnit;
  value: number | null;
  status: KpiStatus;
  reason?: string;
  previous?: number | null;
  variationPct?: number | null;
  polarity: KpiPolarity;
  formula: string;
  sampleSize?: number;
}

export interface KpiComputation {
  kpis: Kpi[];
  counts: Record<StatusCategory, number>;
  discarded: { negative: number; nullValues: number };
  excludedMultiStep: number;
}

const minutes = (a: Date, b: Date) => (b.getTime() - a.getTime()) / 60_000;

export function countByCategory(rows: CohortRow[]): Record<StatusCategory, number> {
  const counts: Record<StatusCategory, number> = {
    pendente: 0, em_atendimento: 0, concluida: 0, cancelada: 0, nao_comparecimento: 0, perdida: 0, inapta: 0, outros: 0,
  };
  for (const r of rows) counts[categorize(r.status)]++;
  return counts;
}

function build(key: string, value: number | null, extra: { reason?: string; sampleSize?: number } = {}): Kpi {
  const d = KPI_BY_KEY[key];
  const hasValue = value !== null && Number.isFinite(value);
  return {
    key, label: d.label, unit: d.unit, polarity: d.polarity, formula: d.formula,
    value: hasValue ? value : null,
    status: hasValue ? "ok" : "sem_dados",
    ...(hasValue ? {} : { reason: extra.reason ?? "Sem dados no período" }),
    ...(extra.sampleSize !== undefined ? { sampleSize: extra.sampleSize } : {}),
  };
}

const pct = (v: number | null) => (v === null ? null : round(v * 100, 1));

/** Calcula todos os KPIs do /kpis para um conjunto de linhas da coorte. */
export function computeKpis(rows: CohortRow[], resolve: TargetResolver, now: Date): KpiComputation {
  const counts = countByCategory(rows);
  const issued = rows.length;
  const closed = CLOSED_CATEGORIES.reduce((s, c) => s + counts[c], 0);

  const eligible = rows.filter((r) => !isMultiStepExcluded(r));
  const excludedMultiStep = rows.length - eligible.length;

  // Só entram na espera as senhas efetivamente chamadas: "não chamada" não é dado descartado.
  const calledWaits = sanitizeDurations(eligible.filter((r) => r.firstCalledAt).map(waitMinutes));
  // started_at é sobrescrito em etapas/rechamada: prefere o 1º evento 'started' (firstStartedAt).
  const startOf = (r: CohortRow) => r.firstStartedAt ?? r.startedAt;
  const startWaits = sanitizeDurations(eligible.filter((r) => startOf(r)).map((r) => minutes(r.createdAt, startOf(r)!)));
  const services = sanitizeDurations(
    rows.filter((r) => r.status === "finished" && r.startedAt && r.finishedAt).map((r) => minutes(r.startedAt!, r.finishedAt!))
  );
  const w = calledWaits.valid;
  const sw = startWaits.valid;
  const sv = services.valid;

  const sla = evaluateSla(rows, resolve, now);
  const within = sla.items.filter((i) => i.within).length;
  const breached = sla.items.length - within;

  const shortSample = (n: number) => (n > 0 && n < MIN_PERCENTILE_SAMPLE ? `Amostra insuficiente (n=${n}, mínimo ${MIN_PERCENTILE_SAMPLE})` : undefined);
  const noCalls = "Nenhuma senha chamada no período";
  const noClosed = "Nenhuma senha encerrada no período";

  const kpis: Kpi[] = [];
  const add = (key: string, value: number | null, extra: { reason?: string; sampleSize?: number } = {}) =>
    kpis.push(build(key, value === null ? null : round(value, 2), extra));
  const addCount = (key: string, n: number) => kpis.push(build(key, n));

  addCount("tickets_emitidos", issued);
  addCount("count_pending", counts.pendente);
  addCount("count_in_service", counts.em_atendimento);
  addCount("count_finished", counts.concluida);
  addCount("count_cancelled", counts.cancelada);
  addCount("count_absent", counts.nao_comparecimento);
  addCount("count_lost", counts.perdida);
  addCount("count_unfit", counts.inapta);
  addCount("count_other", counts.outros);

  add("wait_avg", mean(w), { reason: noCalls, sampleSize: w.length });
  add("wait_median", median(w), { reason: noCalls, sampleSize: w.length });
  add("wait_p90", p90(w), { reason: shortSample(w.length) ?? noCalls, sampleSize: w.length });
  add("wait_p95", p95(w), { reason: shortSample(w.length) ?? noCalls, sampleSize: w.length });
  add("wait_max", max(w), { reason: noCalls, sampleSize: w.length });
  add("start_wait_avg", mean(sw), { reason: "Nenhum atendimento iniciado no período", sampleSize: sw.length });
  add("service_avg", mean(sv), { reason: "Nenhum atendimento concluído com início registrado", sampleSize: sv.length });
  add("service_p90", p90(sv), { reason: shortSample(sv.length) ?? "Nenhum atendimento concluído com início registrado", sampleSize: sv.length });

  const addRate = (key: string, n: number, d: number, reason: string) => {
    kpis.push(build(key, pct(rate(n, d)), { reason, sampleSize: d }));
  };
  addRate("finish_rate_closed", counts.concluida, closed, noClosed);
  addRate("finish_rate_issued", counts.concluida, issued, "Nenhuma senha emitida no período");
  addRate("cancel_rate_closed", counts.cancelada, closed, noClosed);
  addRate("absent_rate_closed", counts.nao_comparecimento, closed, noClosed);
  addRate("lost_rate_closed", counts.perdida, closed, noClosed);

  kpis.push(build("sla_within_pct", pct(rate(within, sla.items.length)), {
    reason: "Nenhuma senha chamada com meta definida", sampleSize: sla.items.length,
  }));
  addCount("sla_within_count", within);
  addCount("sla_breached_count", breached);
  addCount("waiting_now", counts.pendente);
  addCount("in_service_now", counts.em_atendimento);
  addCount("waiting_beyond_target", sla.waitingBeyondTarget);

  for (const d of KPI_DEFINITIONS.filter((x) => x.unavailableReason)) {
    kpis.push({
      key: d.key, label: d.label, unit: d.unit, polarity: d.polarity, formula: d.formula,
      value: null, status: "indisponivel", reason: d.unavailableReason,
    });
  }

  // ordem do catálogo
  const order = new Map(KPI_DEFINITIONS.map((d, i) => [d.key, i]));
  kpis.sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0));

  return {
    kpis,
    counts,
    discarded: {
      negative: calledWaits.discardedNegative + startWaits.discardedNegative + services.discardedNegative,
      nullValues: calledWaits.discardedNull + startWaits.discardedNull + services.discardedNull,
    },
    excludedMultiStep,
  };
}

/** Anexa previous/variationPct (pontos percentuais para taxas; % relativa para o resto). */
export function withComparison(current: Kpi[], previous: Kpi[]): Kpi[] {
  const prevByKey = new Map(previous.map((k) => [k.key, k]));
  return current.map((k) => {
    const p = prevByKey.get(k.key);
    if (!p || k.status === "indisponivel") return k;
    const prevValue = p.value;
    let variation: number | null = null;
    if (k.value !== null && prevValue !== null) {
      if (k.unit === "pct") variation = round(k.value - prevValue, 1);
      else if (prevValue !== 0) variation = round(((k.value - prevValue) / prevValue) * 100, 1);
    }
    return { ...k, previous: prevValue, variationPct: variation };
  });
}

// ---------------------------------------------------------------- série

export interface TimeseriesPoint {
  bucket: string;
  label: string;
  issued: number;
  finished: number;
  absent: number;
  cancelled: number;
  lost: number;
  waitAvg: number | null;
  waitMedian: number | null;
  waitP90: number | null;
  serviceAvg: number | null;
  slaWithinPct: number | null;
}

export function computeTimeseries(
  rows: CohortRow[], g: Granularity, from: string, to: string, tz: string, resolve: TargetResolver, now: Date
): TimeseriesPoint[] {
  const groups = new Map<string, CohortRow[]>();
  for (const r of rows) {
    const k = bucketKey(localParts(r.createdAt, tz).ymd, g);
    const list = groups.get(k);
    if (list) list.push(r); else groups.set(k, [r]);
  }
  return bucketsBetween(from, to, g).map((bucket) => {
    const list = groups.get(bucket) ?? [];
    const counts = countByCategory(list);
    const waits = sanitizeDurations(list.filter((r) => r.firstCalledAt && !isMultiStepExcluded(r)).map(waitMinutes)).valid;
    const svc = sanitizeDurations(
      list.filter((r) => r.status === "finished" && r.startedAt && r.finishedAt).map((r) => minutes(r.startedAt!, r.finishedAt!))
    ).valid;
    const sla = evaluateSla(list, resolve, now).items;
    return {
      bucket,
      label: bucket,
      issued: list.length,
      finished: counts.concluida,
      absent: counts.nao_comparecimento,
      cancelled: counts.cancelada,
      lost: counts.perdida,
      waitAvg: round(mean(waits), 1),
      waitMedian: round(median(waits), 1),
      waitP90: round(p90(waits), 1),
      serviceAvg: round(mean(svc), 1),
      slaWithinPct: pct(rate(sla.filter((i) => i.within).length, sla.length)),
    };
  });
}
