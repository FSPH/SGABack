import { ratePct } from "./stats.ts";
import { bucketKey, bucketsBetween, localParts, type Granularity } from "./filters.ts";

/** Categorias de status, metas de SLA e avaliação (puro). */

export type StatusCategory =
  | "pendente" | "em_atendimento" | "concluida" | "cancelada" | "nao_comparecimento" | "perdida" | "inapta" | "outros";

/** Categorias exclusivas; a soma de todas = emitidas. */
export function categorize(status: string): StatusCategory {
  switch (status) {
    case "waiting": return "pendente";
    case "called":
    case "in_service":
    case "paused": return "em_atendimento";
    case "finished": return "concluida";
    case "cancelled": return "cancelada";
    case "absent": return "nao_comparecimento";
    case "perdida":
    case "perdido": return "perdida";
    case "unfit": return "inapta";
    default: return "outros";
  }
}

export const CLOSED_CATEGORIES: StatusCategory[] = ["concluida", "cancelada", "nao_comparecimento", "perdida", "inapta"];

/** Linha da coorte (1 por ticket emitido no período). Tempos em Date (UTC). */
export interface CohortRow {
  id: number;
  ticketNumber: string;
  serviceId: number;
  serviceName: string;
  serviceSlaMinutes: number | null;
  unitId: number;
  /** Nome da unidade (LEFT JOIN); ausente/null quando a unidade foi removida. */
  unitName?: string | null;
  isPriority: boolean;
  status: string;
  createdAt: Date;
  /** 1ª chamada: COALESCE(MIN(evento 'called'), tickets.called_at). */
  firstCalledAt: Date | null;
  /** A 1ª chamada veio de tickets.called_at apesar de o ticket ter eventos (evento 'called' ausente). */
  calledFromTicket?: boolean;
  /** 1º início: COALESCE(MIN(evento 'started'), tickets.started_at). */
  firstStartedAt?: Date | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  workflowId: number | null;
  currentStep: number | null;
  /** O ticket possui eventos registrados (fonte = events). */
  hasEvents: boolean;
  /** PII: nome do cliente. Só para a tela admin (slaWorstItemsForScreen); NUNCA em CSV/exportações. */
  customerName?: string | null;
}

/** Multi-etapa sem eventos: called_at/started_at são sobrescritos por etapa, então a espera não é confiável. */
export function isMultiStepExcluded(row: CohortRow): boolean {
  return !row.hasEvents && row.workflowId !== null && row.workflowId !== undefined && (row.currentStep ?? 1) > 1;
}

const minutes = (a: Date, b: Date) => (b.getTime() - a.getTime()) / 60_000;

/** Espera (min) até a 1ª chamada, ou null se não chamada. Pode ser negativa (dado corrompido). */
export function waitMinutes(row: CohortRow): number | null {
  return row.firstCalledAt ? minutes(row.createdAt, row.firstCalledAt) : null;
}

// ---------------------------------------------------------------- metas

export type PriorityTier = "priority" | "normal";

export interface TargetOverride {
  serviceId?: number;
  unitId?: number;
  priority?: PriorityTier;
  waitMinutes: number;
}

export interface TargetConfig {
  defaultWaitMinutes: number | null;
  overrides: TargetOverride[];
}

export interface TargetSubject {
  serviceId: number;
  unitId: number;
  isPriority: boolean;
  serviceSlaMinutes: number | null;
}

const same = (a: number | undefined, b: number) => a === b;

/**
 * Meta de espera (min) do ticket. Precedência:
 * override(serviço+unidade+prioridade) > (serviço+prioridade) > (serviço+unidade) > (serviço)
 * > Service.slaMinutes > overrides globais (unidade+prioridade, prioridade, unidade) > padrão global > sem meta.
 */
export function resolveTarget(cfg: TargetConfig, t: TargetSubject): number | null {
  const tier: PriorityTier = t.isPriority ? "priority" : "normal";
  const find = (s: boolean, u: boolean, p: boolean) =>
    cfg.overrides.find(
      (o) =>
        (s ? same(o.serviceId, t.serviceId) : o.serviceId === undefined) &&
        (u ? same(o.unitId, t.unitId) : o.unitId === undefined) &&
        (p ? o.priority === tier : o.priority === undefined)
    )?.waitMinutes;

  const specific = find(true, true, true) ?? find(true, false, true) ?? find(true, true, false) ?? find(true, false, false);
  if (specific !== undefined) return specific;
  if (t.serviceSlaMinutes !== null && t.serviceSlaMinutes !== undefined && t.serviceSlaMinutes > 0) return t.serviceSlaMinutes;
  const global = find(false, true, true) ?? find(false, false, true) ?? find(false, true, false);
  if (global !== undefined) return global;
  return cfg.defaultWaitMinutes ?? null;
}

export type TargetResolver = (row: CohortRow) => number | null;

export const makeResolver = (cfg: TargetConfig): TargetResolver => (row) =>
  resolveTarget(cfg, {
    serviceId: row.serviceId, unitId: row.unitId, isPriority: row.isPriority, serviceSlaMinutes: row.serviceSlaMinutes,
  });

// ---------------------------------------------------------------- avaliação

export interface SlaItem {
  row: CohortRow;
  wait: number;
  target: number;
  /** Limite inclusivo: espera <= meta */
  within: boolean;
}

export interface SlaEvaluation {
  items: SlaItem[];
  withoutTarget: number;
  notCalled: number;
  excludedMultiStep: number;
  discardedWait: number;
  waitingBeyondTarget: number;
}

export function evaluateSla(rows: CohortRow[], resolve: TargetResolver, now: Date): SlaEvaluation {
  const ev: SlaEvaluation = { items: [], withoutTarget: 0, notCalled: 0, excludedMultiStep: 0, discardedWait: 0, waitingBeyondTarget: 0 };
  for (const row of rows) {
    if (isMultiStepExcluded(row)) { ev.excludedMultiStep++; continue; }
    const wait = waitMinutes(row);
    const target = resolve(row);
    if (wait === null) {
      ev.notCalled++;
      if (row.status === "waiting" && target !== null && minutes(row.createdAt, now) > target) ev.waitingBeyondTarget++;
      continue;
    }
    if (wait < 0) { ev.discardedWait++; continue; }
    if (target === null) { ev.withoutTarget++; continue; }
    ev.items.push({ row, wait, target, within: wait <= target });
  }
  return ev;
}

/** withinPct em percentual 0..100 (1 casa). */
export interface SlaGroup { id: number; name: string; evaluated: number; within: number; breached: number; withinPct: number | null }

function groupBy(items: SlaItem[], idOf: (r: CohortRow) => number, nameOf: (r: CohortRow) => string): SlaGroup[] {
  const map = new Map<number, SlaGroup>();
  for (const it of items) {
    const id = idOf(it.row);
    const g = map.get(id) ?? { id, name: nameOf(it.row), evaluated: 0, within: 0, breached: 0, withinPct: null };
    g.evaluated++;
    if (it.within) g.within++; else g.breached++;
    map.set(id, g);
  }
  return [...map.values()]
    .map((g) => ({ ...g, withinPct: ratePct(g.within, g.evaluated) }))
    .sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
}

export const slaByService = (items: SlaItem[]) => groupBy(items, (r) => r.serviceId, (r) => r.serviceName);
export const slaByUnit = (items: SlaItem[]) => groupBy(items, (r) => r.unitId, (r) => r.unitName ?? `Unidade #${r.unitId}`);

/** Evolução do % (0..100) dentro da meta por bucket (preenche buckets vazios com null). */
export function slaEvolution(items: SlaItem[], g: Granularity, from: string, to: string, tz: string) {
  const acc = new Map<string, { evaluated: number; within: number }>();
  for (const it of items) {
    const k = bucketKey(localParts(it.row.createdAt, tz).ymd, g);
    const cur = acc.get(k) ?? { evaluated: 0, within: 0 };
    cur.evaluated++;
    if (it.within) cur.within++;
    acc.set(k, cur);
  }
  return bucketsBetween(from, to, g).map((bucket) => {
    const c = acc.get(bucket);
    return { bucket, evaluated: c?.evaluated ?? 0, withinPct: c ? ratePct(c.within, c.evaluated) : null };
  });
}

/** Distribuição da espera relativa à meta (espera / meta). */
export const DISTRIBUTION_BUCKETS = [
  { bucket: "até 50% da meta", max: 0.5 },
  { bucket: "50% a 100%", max: 1 },
  { bucket: "100% a 150%", max: 1.5 },
  { bucket: "150% a 200%", max: 2 },
  { bucket: "acima de 200%", max: Infinity },
];

export function slaDistribution(items: SlaItem[]) {
  const counts = DISTRIBUTION_BUCKETS.map((b) => ({ bucket: b.bucket, count: 0 }));
  for (const it of items) {
    const ratio = it.target > 0 ? it.wait / it.target : Infinity;
    // limite inclusivo: ratio == 1 pertence a "50% a 100%"
    const idx = DISTRIBUTION_BUCKETS.findIndex((b) => ratio <= b.max);
    counts[idx === -1 ? counts.length - 1 : idx].count++;
  }
  return counts;
}

export interface WorstItem {
  ticketId: number;
  ticketNumber: string;
  serviceName: string;
  isPriority: boolean;
  createdAt: string;
  calledAt: string | null;
  waitMinutes: number;
  targetMinutes: number;
  excessMinutes: number;
}

/** Senhas fora da meta, da maior para a menor violação (sem dados pessoais). */
export function slaWorstItems(items: SlaItem[]): WorstItem[] {
  return items
    .filter((i) => !i.within)
    .map((i) => ({
      ticketId: i.row.id,
      ticketNumber: i.row.ticketNumber,
      serviceName: i.row.serviceName,
      isPriority: i.row.isPriority,
      createdAt: i.row.createdAt.toISOString(),
      calledAt: i.row.firstCalledAt ? i.row.firstCalledAt.toISOString() : null,
      waitMinutes: round1(i.wait),
      targetMinutes: i.target,
      excessMinutes: round1(i.wait - i.target),
    }))
    .sort((a, b) => b.excessMinutes - a.excessMinutes || a.ticketId - b.ticketId);
}

/** Item da tela de SLA: o mesmo de WorstItem + nome do cliente (PII; apenas tela admin, nunca CSV). */
export interface WorstItemWithCustomer extends WorstItem {
  customerName: string | null;
}

/** Piores casos para a TELA: reusa slaWorstItems (mesma ordem/valores) e acrescenta o nome do cliente. */
export function slaWorstItemsForScreen(items: SlaItem[]): WorstItemWithCustomer[] {
  const names = new Map(items.map((i) => [i.row.id, i.row.customerName ?? null]));
  return slaWorstItems(items).map((w) => ({ ...w, customerName: names.get(w.ticketId) ?? null }));
}

const round1 = (n: number) => Math.round(n * 10) / 10;
