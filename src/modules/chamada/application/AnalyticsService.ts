import { z } from "zod";
import { AnalyticsModel, isMissingEventsTable, type DemandMetric, type DemandRow } from "../infra/AnalyticsModel.ts";
import { AnalyticsTargetsService, AnalyticsValidationError, type TargetsSettings } from "./AnalyticsTargetsService.ts";
import {
  addDays, describeFilters, diffDays, parseFilters, zodIssues,
  type AnalyticsFilters, type Granularity, type Period,
} from "../domain/analytics/filters.ts";
import { computeKpis, computeTimeseries, withComparison, type TimeseriesPoint } from "../domain/analytics/aggregate.ts";
import {
  evaluateSla, makeResolver, slaByService, slaByUnit, slaDistribution, slaEvolution, slaWorstItems, slaWorstItemsForScreen,
  type CohortRow, type TargetResolver,
} from "../domain/analytics/sla.ts";
import { rate } from "../domain/analytics/stats.ts";
import { toCsv, type CsvColumn } from "../domain/analytics/csv.ts";

/** Orquestra filtros, metas, consultas e agregações; monta os payloads do contrato /api/analytics. */

export const EXPORT_ROW_LIMIT = 10_000;

export type Source = "events" | "tickets" | "mixed";

export interface Prepared {
  filters: AnalyticsFilters;
  targets: TargetsSettings;
  resolve: TargetResolver;
  now: Date;
}

export interface Cohort {
  rows: CohortRow[];
  truncated: boolean;
  eventsAvailable: boolean;
}

const granularitySchema = z.enum(["day", "week", "month"]).default("day");
const demandMetricSchema = z.enum(["issued", "called", "finished"]).default("issued");
const slaQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  sort: z.enum(["delay_desc"]).default("delay_desc"),
});
const exportQuerySchema = z.object({
  report: z.enum(["performance", "demand", "sla"]),
  format: z.enum(["csv"]).default("csv"),
  granularity: granularitySchema,
  metric: demandMetricSchema,
});

function parseWith<S extends z.ZodTypeAny>(schema: S, query: Record<string, string | undefined>): Required<z.infer<S>> {
  const r = schema.safeParse(query);
  if (!r.success) throw new AnalyticsValidationError(zodIssues(r.error));
  return r.data as Required<z.infer<S>>;
}

const DOW_NAMES = ["domingo", "segunda", "terca", "quarta", "quinta", "sexta", "sabado"];

export class AnalyticsService {
  /** Valida filtros (400 via AnalyticsValidationError) e carrega fuso/metas. */
  static async prepare(query: Record<string, string | undefined>, now = new Date()): Promise<Prepared> {
    const targets = await AnalyticsTargetsService.load();
    const parsed = parseFilters(query, { timezone: targets.timezone, now });
    if (parsed.ok !== true) throw new AnalyticsValidationError(parsed.issues);
    return { filters: parsed.value, targets, resolve: makeResolver(targets), now };
  }

  private static async cohort(f: AnalyticsFilters, period: Period): Promise<Cohort> {
    try {
      const r = await AnalyticsModel.fetchCohort(f, period, true);
      return { ...r, eventsAvailable: true };
    } catch (e) {
      if (!isMissingEventsTable(e)) throw e;
      const r = await AnalyticsModel.fetchCohort(f, period, false);
      return { ...r, eventsAvailable: false };
    }
  }

  private static async eventsSince(available: boolean): Promise<string | null> {
    if (!available) return null;
    try {
      const d = await AnalyticsModel.eventsSince();
      return d ? d.toISOString() : null;
    } catch (e) {
      if (isMissingEventsTable(e)) return null;
      throw e;
    }
  }

  static sourceOf(c: Pick<Cohort, "rows" | "eventsAvailable">): Source {
    if (!c.eventsAvailable || c.rows.length === 0) return c.eventsAvailable ? "events" : "tickets";
    const withEvents = c.rows.filter((r) => r.hasEvents).length;
    if (withEvents === c.rows.length) return c.rows.some((r) => r.calledFromTicket) ? "mixed" : "events";
    return withEvents === 0 ? "tickets" : "mixed";
  }

  /** Meta comum dos endpoints (também usada por AnalyticsTimingsService). */
  static async meta(p: Prepared, c: Cohort, extra: Record<string, unknown> = {}) {
    const f = p.filters;
    return {
      timezone: f.timezone,
      period: { from: f.from, to: f.to },
      ...(f.previous ? { previousPeriod: { from: f.previous.from, to: f.previous.to } } : {}),
      cohort: "emissao" as const,
      source: this.sourceOf(c),
      eventsSince: await this.eventsSince(c.eventsAvailable),
      generatedAt: p.now.toISOString(),
      filtersApplied: describeFilters(f),
      ...(c.truncated ? { truncated: true } : {}),
      ...extra,
    };
  }

  // ------------------------------------------------------------ /kpis
  static async kpis(p: Prepared) {
    const c = await this.cohort(p.filters, p.filters);
    const cur = computeKpis(c.rows, p.resolve, p.now);
    let kpis = cur.kpis;
    if (p.filters.previous) {
      const prev = await this.cohort(p.filters, p.filters.previous);
      kpis = withComparison(cur.kpis, computeKpis(prev.rows, p.resolve, p.now).kpis);
    }
    return {
      meta: await this.meta(p, c, { discarded: cur.discarded, excludedMultiStep: cur.excludedMultiStep }),
      kpis,
    };
  }

  // ------------------------------------------------------------ /timeseries
  static parseGranularity(query: Record<string, string | undefined>): Granularity {
    return parseWith(z.object({ granularity: granularitySchema }), query).granularity;
  }

  private static series(p: Prepared, rows: CohortRow[], g: Granularity, period: Period): TimeseriesPoint[] {
    return computeTimeseries(rows, g, period.from, period.to, p.filters.timezone, p.resolve, p.now);
  }

  static async timeseries(p: Prepared, g: Granularity) {
    const c = await this.cohort(p.filters, p.filters);
    const points = this.series(p, c.rows, g, p.filters);
    let previousPoints: TimeseriesPoint[] | undefined;
    if (p.filters.previous) {
      const prev = await this.cohort(p.filters, p.filters.previous);
      previousPoints = this.series(p, prev.rows, g, p.filters.previous);
    }
    return { meta: await this.meta(p, c), granularity: g, points, ...(previousPoints ? { previousPoints } : {}) };
  }

  // ------------------------------------------------------------ /demand
  static parseMetric(query: Record<string, string | undefined>): DemandMetric {
    return parseWith(z.object({ metric: demandMetricSchema }), query).metric;
  }

  private static async demandRows(f: AnalyticsFilters, metric: DemandMetric): Promise<{ rows: DemandRow[]; eventsAvailable: boolean }> {
    try {
      return { rows: await AnalyticsModel.fetchDemand(f, metric, true), eventsAvailable: true };
    } catch (e) {
      if (!isMissingEventsTable(e)) throw e;
      return { rows: await AnalyticsModel.fetchDemand(f, metric, false), eventsAvailable: false };
    }
  }

  /** Ocorrências de cada dia da semana (0=dom) no período — base da média por dia. */
  static dowOccurrences(from: string, to: string): number[] {
    const occ = Array(7).fill(0);
    const total = diffDays(from, to);
    for (let i = 0; i <= total; i++) occ[new Date(`${addDays(from, i)}T00:00:00Z`).getUTCDay()]++;
    return occ;
  }

  static buildDemand(rows: DemandRow[], from: string, to: string) {
    const grid = new Map(rows.map((r) => [`${r.dow}-${r.hour}`, r.count]));
    const cells: Array<{ dow: number; hour: number; count: number }> = [];
    const totalsByHour = Array(24).fill(0);
    const totalsByDow = Array(7).fill(0);
    let peak: { dow: number; hour: number; count: number } | null = null;
    let maxCount = 0;
    for (let dow = 0; dow < 7; dow++) {
      for (let hour = 0; hour < 24; hour++) {
        const count = grid.get(`${dow}-${hour}`) ?? 0;
        cells.push({ dow, hour, count });
        totalsByHour[hour] += count;
        totalsByDow[dow] += count;
        if (count > maxCount) { maxCount = count; peak = { dow, hour, count }; }
      }
    }
    const occ = this.dowOccurrences(from, to);
    const avgByDow = totalsByDow.map((t, d) => (occ[d] > 0 ? Math.round((t / occ[d]) * 10) / 10 : null));
    return { cells, max: maxCount, totalsByHour, totalsByDow, avgByDow, peak };
  }

  static async demand(p: Prepared, metric: DemandMetric) {
    const f = p.filters;
    const main = await this.demandRows(f, metric);
    const issued = metric === "issued" ? main : await this.demandRows(f, "issued");
    const finished = metric === "finished" ? main : await this.demandRows(f, "finished");
    const sumByHour = (rows: DemandRow[]) => {
      const out = Array(24).fill(0);
      for (const r of rows) out[r.hour] += r.count;
      return out as number[];
    };
    const issuedByHour = sumByHour(issued.rows);
    const finishedByHour = sumByHour(finished.rows);
    const eventsAvailable = main.eventsAvailable;
    const meta = await this.meta(p, { rows: [], truncated: false, eventsAvailable });
    // Demanda é contagem direta por data (emissão/evento); a origem é eventos quando a tabela existe.
    return {
      meta: { ...meta, source: (eventsAvailable ? "events" : "tickets") as Source },
      metric,
      ...this.buildDemand(main.rows, f.from, f.to),
      arrivalsVsServed: issuedByHour.map((n, hour) => ({ hour, issued: n, finished: finishedByHour[hour] })),
    };
  }

  // ------------------------------------------------------------ /sla
  static parseSlaQuery(query: Record<string, string | undefined>) {
    return parseWith(slaQuerySchema, query);
  }

  private static evolutionGranularity(f: AnalyticsFilters): Granularity {
    const days = diffDays(f.from, f.to) + 1;
    return days <= 31 ? "day" : days <= 180 ? "week" : "month";
  }

  /** Resumo do SLA: fonte única para o /sla e para o CSV (totais idênticos). */
  private static slaSummary(ev: ReturnType<typeof evaluateSla>) {
    const within = ev.items.filter((i) => i.within).length;
    const pct = rate(within, ev.items.length);
    return {
      evaluated: ev.items.length,
      within,
      breached: ev.items.length - within,
      withoutTarget: ev.withoutTarget,
      notCalled: ev.notCalled,
      withinPct: pct === null ? null : Math.round(pct * 1000) / 10,
      waitingBeyondTarget: ev.waitingBeyondTarget,
      excludedMultiStep: ev.excludedMultiStep,
    };
  }

  static async sla(p: Prepared, page = 1, pageSize = 20) {
    const f = p.filters;
    const c = await this.cohort(f, f);
    const ev = evaluateSla(c.rows, p.resolve, p.now);
    // Tela admin: inclui o nome do cliente (PII). O CSV usa slaWorstItems, que não o carrega.
    const worst = slaWorstItemsForScreen(ev.items);
    const start = (page - 1) * pageSize;
    return {
      meta: await this.meta(p, c, { excludedMultiStep: ev.excludedMultiStep, discarded: { negative: ev.discardedWait, nullValues: 0 } }),
      summary: this.slaSummary(ev),
      byService: slaByService(ev.items),
      byUnit: slaByUnit(ev.items),
      evolution: slaEvolution(ev.items, this.evolutionGranularity(f), f.from, f.to, f.timezone).map((e) => ({
        ...e, withinPct: e.withinPct === null ? null : Math.round(e.withinPct * 1000) / 10,
      })),
      distribution: slaDistribution(ev.items),
      worst: { page, pageSize, total: worst.length, items: worst.slice(start, start + pageSize) },
    };
  }

  // ------------------------------------------------------------ /export
  static parseExportQuery(query: Record<string, string | undefined>) {
    return parseWith(exportQuerySchema, query);
  }

  private static preamble(p: Prepared, c: Cohort | { eventsAvailable: boolean; rows: CohortRow[] }, extra: string[] = []): string[] {
    const f = p.filters;
    const filters = Object.entries(describeFilters(f)).map(([k, v]) => `${k}=${v}`).join(", ") || "nenhum";
    return [
      `periodo: ${f.from} a ${f.to}`,
      `filtros: ${filters}`,
      `fuso: ${f.timezone} (horarios de data/hora em UTC, ISO 8601)`,
      `fonte: ${this.sourceOf(c)}`,
      `gerado em: ${p.now.toISOString()}`,
      ...extra,
    ];
  }

  /** CSV com whitelist fixa de colunas, mesmos filtros/caminho de cálculo dos endpoints JSON. Sem PII. */
  static async exportCsv(p: Prepared, q: { report: "performance" | "demand" | "sla"; granularity: Granularity; metric: DemandMetric }) {
    const f = p.filters;
    const filename = `analytics-${q.report}-${f.from}_${f.to}.csv`;

    if (q.report === "performance") {
      const c = await this.cohort(f, f);
      const points = this.series(p, c.rows, q.granularity, f);
      const cols: CsvColumn<TimeseriesPoint>[] = [
        { header: "periodo", value: (r) => r.bucket },
        { header: "emitidas", value: (r) => r.issued },
        { header: "concluidas", value: (r) => r.finished },
        { header: "nao_comparecimentos", value: (r) => r.absent },
        { header: "canceladas", value: (r) => r.cancelled },
        { header: "perdidas", value: (r) => r.lost },
        { header: "espera_media_min", value: (r) => r.waitAvg },
        { header: "espera_mediana_min", value: (r) => r.waitMedian },
        { header: "espera_p90_min", value: (r) => r.waitP90 },
        { header: "atendimento_medio_min", value: (r) => r.serviceAvg },
        { header: "sla_cumprido_pct", value: (r) => r.slaWithinPct },
      ];
      return { filename, body: toCsv(points, cols, { preamble: this.preamble(p, c, [`granularidade: ${q.granularity}`]) }) };
    }

    if (q.report === "demand") {
      const main = await this.demandRows(f, q.metric);
      const built = this.buildDemand(main.rows, f.from, f.to);
      const cols: CsvColumn<{ dow: number; hour: number; count: number }>[] = [
        { header: "dia_semana", value: (r) => DOW_NAMES[r.dow] },
        { header: "hora", value: (r) => r.hour },
        { header: q.metric === "issued" ? "emitidas" : q.metric === "called" ? "chamadas" : "finalizadas", value: (r) => r.count },
      ];
      return {
        filename,
        body: toCsv(built.cells, cols, {
          preamble: this.preamble(p, { rows: [], eventsAvailable: main.eventsAvailable }, [`metrica: ${q.metric}`]),
        }),
      };
    }

    const c = await this.cohort(f, f);
    const ev = evaluateSla(c.rows, p.resolve, p.now);
    const worst = slaWorstItems(ev.items);
    const capped = worst.slice(0, EXPORT_ROW_LIMIT);
    const warn = worst.length > EXPORT_ROW_LIMIT
      ? [`aviso: exportacao limitada a ${EXPORT_ROW_LIMIT} de ${worst.length} linhas`]
      : [];
    const cols: CsvColumn<(typeof capped)[number]>[] = [
      { header: "senha", value: (r) => r.ticketNumber },
      { header: "servico", value: (r) => r.serviceName },
      { header: "prioridade", value: (r) => r.isPriority },
      { header: "emitida_em", value: (r) => r.createdAt },
      { header: "chamada_em", value: (r) => r.calledAt },
      { header: "espera_min", value: (r) => r.waitMinutes },
      { header: "meta_min", value: (r) => r.targetMinutes },
      { header: "excesso_min", value: (r) => r.excessMinutes },
    ];
    const summary = this.slaSummary(ev);
    const summaryCols: CsvColumn<typeof summary>[] = [
      { header: "avaliadas", value: (r) => r.evaluated },
      { header: "dentro", value: (r) => r.within },
      { header: "fora", value: (r) => r.breached },
      { header: "sem_meta", value: (r) => r.withoutTarget },
      { header: "nao_chamadas", value: (r) => r.notCalled },
      { header: "dentro_pct", value: (r) => r.withinPct },
    ];
    const serviceCols: CsvColumn<ReturnType<typeof slaByService>[number]>[] = [
      { header: "servico", value: (r) => r.name },
      { header: "avaliadas", value: (r) => r.evaluated },
      { header: "dentro", value: (r) => r.within },
      { header: "fora", value: (r) => r.breached },
      { header: "dentro_pct", value: (r) => (r.withinPct === null ? null : Math.round(r.withinPct * 1000) / 10) },
    ];
    // Blocos seguidos no mesmo arquivo: BOM e preâmbulo só no 1º; os demais ganham linha de título "# bloco".
    const stripBom = (s: string) => s.replace(/^\uFEFF/, "");
    const body = [
      toCsv([summary], summaryCols, { preamble: [...this.preamble(p, c, warn), "bloco: resumo"] }),
      stripBom(toCsv(slaByService(ev.items), serviceCols, { preamble: ["bloco: por servico"] })),
      stripBom(toCsv(capped, cols, { preamble: ["bloco: maiores violacoes"] })),
    ].join("\r\n");
    return { filename, body };
  }
}
