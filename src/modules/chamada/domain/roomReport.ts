import { MAX_PLAUSIBLE_MIN } from "./analytics/workflowTimings.ts";

/**
 * Atendimentos por sala num período (Painel). Puro: sem banco e sem PII de cliente (só ids, números e nomes de equipe).
 * Realizado = evento "finished" na sala; tempo = último "started" do mesmo ticket até o "finished"; ausente/cancelado
 * = eventos "absent"/"cancelled" na sala; operadores = quem gerou eventos na sala no período.
 */
export type RoomReportEventType = "started" | "finished" | "absent" | "cancelled" | "called";

export interface RoomReportEvent {
  ticketId: number;
  eventType: string;
  occurredAt: Date;
  roomId: number | null;
  operatorId: number | null;
}

export interface RoomReportRoom {
  id: number;
  name: string;
  /** Nomes dos serviços (etapas) atendidos pela sala. */
  stages: string[];
}

export interface RoomReportRow {
  roomId: number;
  name: string;
  stage: string;
  attended: number;
  avgServiceMin: number | null;
  absent: number;
  cancelled: number;
  operatorIds: number[];
}

export interface RoomReport {
  rows: RoomReportRow[];
  total: { attended: number; avgServiceMin: number | null; absent: number; cancelled: number };
}

const round = (n: number) => Math.round(n);

export function buildRoomReport(rooms: RoomReportRoom[], events: RoomReportEvent[]): RoomReport {
  const sorted = [...events].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
  const lastStart = new Map<number, Date>();
  const acc = new Map<number, { attended: number; durations: number[]; absent: number; cancelled: number; operators: Set<number> }>();
  const of = (id: number) => acc.get(id) ?? (acc.set(id, { attended: 0, durations: [], absent: 0, cancelled: 0, operators: new Set() }), acc.get(id)!);

  for (const e of sorted) {
    if (e.eventType === "started") lastStart.set(e.ticketId, e.occurredAt);
    if (e.roomId === null) continue;
    const a = of(e.roomId);
    if (e.operatorId !== null && ["called", "started", "finished", "absent", "cancelled"].includes(e.eventType)) a.operators.add(e.operatorId);
    if (e.eventType === "finished") {
      a.attended++;
      const since = lastStart.get(e.ticketId);
      if (since) {
        const min = (e.occurredAt.getTime() - since.getTime()) / 60_000;
        if (min >= 0 && min <= MAX_PLAUSIBLE_MIN) a.durations.push(min);
      }
    } else if (e.eventType === "absent") a.absent++;
    else if (e.eventType === "cancelled") a.cancelled++;
  }

  const avg = (xs: number[]) => (xs.length ? round(xs.reduce((s, x) => s + x, 0) / xs.length) : null);
  const rows = rooms.map((r): RoomReportRow => {
    const a = acc.get(r.id);
    return {
      roomId: r.id,
      name: r.name,
      stage: r.stages.join(", "),
      attended: a?.attended ?? 0,
      avgServiceMin: a ? avg(a.durations) : null,
      absent: a?.absent ?? 0,
      cancelled: a?.cancelled ?? 0,
      operatorIds: a ? [...a.operators] : [],
    };
  }).sort((x, y) => x.name.localeCompare(y.name, "pt-BR", { numeric: true }));
  const all = [...acc.entries()].filter(([id]) => rooms.some((r) => r.id === id)).flatMap(([, a]) => a.durations);
  return {
    rows,
    total: {
      attended: rows.reduce((s, r) => s + r.attended, 0),
      avgServiceMin: avg(all),
      absent: rows.reduce((s, r) => s + r.absent, 0),
      cancelled: rows.reduce((s, r) => s + r.cancelled, 0),
    },
  };
}

// ─── Período ────────────────────────────────────────────────────────────────

export const ROOM_REPORT_PERIODS = ["today", "week", "month", "custom"] as const;
export type RoomReportPeriod = (typeof ROOM_REPORT_PERIODS)[number];
const BRT_OFFSET_H = 3;
const MAX_CUSTOM_DAYS = 92;
const DAY_MS = 86_400_000;

/** Início do dia de negócio (UTC-3) que contém `d`. */
export function businessDayStartOf(d: Date): Date {
  const shifted = new Date(d.getTime() - BRT_OFFSET_H * 3_600_000);
  return new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate(), BRT_OFFSET_H));
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Instante ISO-8601 com fuso (ex.: 2026-11-01T11:30:00.000Z), como o Histórico envia. */
const INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
const SECOND_MS = 1_000;

/**
 * Limite do intervalo livre. Data (AAAA-MM-DD) = dia de negócio inteiro (UTC-3); o fim é exclusivo (dia seguinte).
 * Instante ISO = o próprio instante; no fim soma 1s, pois o front envia "HH:mm:59" para incluir o último minuto.
 */
function parseBound(value: string | undefined, end: boolean): Date | null {
  if (!value) return null;
  if (DATE_RE.test(value)) {
    const [y, m, d] = value.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d + (end ? 1 : 0), BRT_OFFSET_H));
  }
  if (!INSTANT_RE.test(value)) return null;
  const t = new Date(value).getTime();
  return Number.isNaN(t) ? null : new Date(end ? t + SECOND_MS : t);
}

export type RangeResult = { ok: true; from: Date; to: Date } | { ok: false; field: string; message: string };

/** Hoje (desde o início do dia), semana (desde a segunda-feira), mês (desde o dia 1) ou intervalo livre (`to` inclusivo; data ou instante ISO). */
export function resolveRoomReportRange(period: RoomReportPeriod, now: Date, fromStr?: string, toStr?: string): RangeResult {
  const today = businessDayStartOf(now);
  if (period === "today") return { ok: true, from: today, to: now };
  if (period === "week") {
    const dow = new Date(today.getTime() - BRT_OFFSET_H * 3_600_000).getUTCDay(); // 0=dom
    return { ok: true, from: new Date(today.getTime() - ((dow + 6) % 7) * DAY_MS), to: now };
  }
  if (period === "month") {
    const s = new Date(today.getTime() - BRT_OFFSET_H * 3_600_000);
    return { ok: true, from: new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), 1, BRT_OFFSET_H)), to: now };
  }
  const from = parseBound(fromStr, false);
  const toExclusive = parseBound(toStr, true);
  if (!from || !toExclusive) return { ok: false, field: "from", message: "Informe from e to (AAAA-MM-DD ou data e hora ISO-8601)" };
  if (toExclusive <= from) return { ok: false, field: "to", message: "Período inválido" };
  if ((toExclusive.getTime() - from.getTime()) / DAY_MS > MAX_CUSTOM_DAYS) return { ok: false, field: "to", message: `Período máximo de ${MAX_CUSTOM_DAYS} dias` };
  return { ok: true, from, to: toExclusive < now ? toExclusive : now };
}
