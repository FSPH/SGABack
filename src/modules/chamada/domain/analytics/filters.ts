import { z } from "zod";

/** Filtros e janelas de tempo do analytics (puro: sem hono/prisma). */

export const DEFAULT_TIMEZONE = "America/Sao_Paulo";
export const MAX_WINDOW_DAYS = 366;

/** Whitelist de fusos aceitos (todos os fusos do Brasil + UTC); ainda validados via Intl. */
export const ALLOWED_TIMEZONES = [
  "America/Sao_Paulo", "America/Manaus", "America/Fortaleza", "America/Bahia", "America/Belem",
  "America/Cuiaba", "America/Campo_Grande", "America/Recife", "America/Noronha", "America/Rio_Branco",
  "America/Porto_Velho", "America/Boa_Vista", "America/Araguaina", "America/Maceio", "America/Santarem",
  "UTC",
] as const;

export function isValidTimezone(tz: unknown): tz is string {
  if (typeof tz !== "string" || !(ALLOWED_TIMEZONES as readonly string[]).includes(tz)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;

export function isValidYmd(s: string): boolean {
  if (!YMD.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const ymdToUtcMs = (s: string) => {
  const [y, m, d] = s.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
};

export function addDays(ymd: string, n: number): string {
  return new Date(ymdToUtcMs(ymd) + n * 86_400_000).toISOString().slice(0, 10);
}

/** Diferença em dias (b - a). */
export function diffDays(a: string, b: string): number {
  return Math.round((ymdToUtcMs(b) - ymdToUtcMs(a)) / 86_400_000);
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function partsFormatter(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    fmtCache.set(tz, f);
  }
  return f;
}

export interface LocalParts { ymd: string; hour: number; dow: number }

/** Data/hora/dia-da-semana (0=domingo) de um instante no fuso informado. */
export function localParts(date: Date, tz: string): LocalParts {
  const p: Record<string, string> = {};
  for (const part of partsFormatter(tz).formatToParts(date)) p[part.type] = part.value;
  const ymd = `${p.year}-${p.month}-${p.day}`;
  return { ymd, hour: Number(p.hour) % 24, dow: new Date(ymdToUtcMs(ymd)).getUTCDay() };
}

function offsetMs(date: Date, tz: string): number {
  const p: Record<string, string> = {};
  for (const part of partsFormatter(tz).formatToParts(date)) p[part.type] = part.value;
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** Instante UTC em que `ymd` 00:00 começa no fuso `tz`. */
export function zonedStartOfDayUtc(ymd: string, tz: string): Date {
  const guess = ymdToUtcMs(ymd);
  const first = guess - offsetMs(new Date(guess), tz);
  return new Date(guess - offsetMs(new Date(first), tz));
}

export type PriorityFilter = "all" | "priority" | "normal";

export interface Period {
  from: string;
  to: string;
  /** Início inclusivo (UTC) */
  fromUtc: Date;
  /** Fim exclusivo (UTC): 00:00 local do dia seguinte a `to` */
  toUtc: Date;
}

export interface AnalyticsFilters extends Period {
  timezone: string;
  unitId?: number;
  serviceId?: number;
  priority: PriorityFilter;
  priorityType?: string;
  statuses?: string[];
  hourFrom?: number;
  hourTo?: number;
  operatorId?: number;
  compare: "none" | "previous";
  previous?: Period;
}

export interface FilterIssue { path: string; message: string }
export type FilterParse =
  | { ok: true; value: AnalyticsFilters; issues?: undefined }
  | { ok: false; issues: FilterIssue[]; value?: undefined };

export function buildPeriod(from: string, to: string, tz: string): Period {
  return { from, to, fromUtc: zonedStartOfDayUtc(from, tz), toUtc: zonedStartOfDayUtc(addDays(to, 1), tz) };
}

/** Período imediatamente anterior, com a mesma duração em dias. */
export function previousPeriod(from: string, to: string, tz: string): Period {
  const days = diffDays(from, to) + 1;
  const prevTo = addDays(from, -1);
  const prevFrom = addDays(prevTo, -(days - 1));
  return buildPeriod(prevFrom, prevTo, tz);
}

const optInt = (min: number, max: number) =>
  z.preprocess(
    (v) => (v === "" || v === undefined || v === null ? undefined : Number(v)),
    z.number().int().min(min).max(max).optional()
  );

const STATUS_RE = /^[a-z_]{1,32}$/;

const baseShape = {
  from: z.string().optional(),
  to: z.string().optional(),
  unitId: optInt(1, 2_147_483_647),
  serviceId: optInt(1, 2_147_483_647),
  priority: z.enum(["all", "priority", "normal"]).default("all"),
  priorityType: z.string().trim().min(1).max(64).optional(),
  status: z.string().max(200).optional(),
  hourFrom: optInt(0, 23),
  hourTo: optInt(0, 23),
  operatorId: optInt(1, 2_147_483_647),
  compare: z.enum(["none", "previous"]).default("none"),
};

export const filtersQuerySchema = z.object(baseShape);

export const zodIssues = (error: z.ZodError): FilterIssue[] =>
  error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));

/**
 * Valida os filtros comuns. `from`/`to` ausentes => últimos 7 dias terminando hoje (no fuso).
 * `now` é injetável para testes.
 */
export function parseFilters(
  query: Record<string, string | undefined>,
  opts: { timezone?: string; now?: Date } = {}
): FilterParse {
  const timezone = opts.timezone && isValidTimezone(opts.timezone) ? opts.timezone : DEFAULT_TIMEZONE;
  const parsed = filtersQuerySchema.safeParse(query);
  if (!parsed.success) return { ok: false, issues: zodIssues(parsed.error) };
  const q = parsed.data;
  const issues: FilterIssue[] = [];

  const today = localParts(opts.now ?? new Date(), timezone).ymd;
  const to = q.to ?? today;
  const from = q.from ?? addDays(to, -6);
  if (!isValidYmd(from)) issues.push({ path: "from", message: "Data inválida (use YYYY-MM-DD)" });
  if (!isValidYmd(to)) issues.push({ path: "to", message: "Data inválida (use YYYY-MM-DD)" });
  if (issues.length === 0) {
    if (from > to) issues.push({ path: "from", message: "from deve ser anterior ou igual a to" });
    else if (diffDays(from, to) + 1 > MAX_WINDOW_DAYS) {
      issues.push({ path: "to", message: `Janela máxima de ${MAX_WINDOW_DAYS} dias` });
    }
  }

  let statuses: string[] | undefined;
  if (q.status) {
    statuses = q.status.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (statuses.length === 0 || statuses.length > 12 || statuses.some((s) => !STATUS_RE.test(s))) {
      issues.push({ path: "status", message: "Status inválido" });
    }
  }

  let hourFrom = q.hourFrom;
  let hourTo = q.hourTo;
  if (hourFrom !== undefined || hourTo !== undefined) {
    hourFrom = hourFrom ?? 0;
    hourTo = hourTo ?? 23;
    if (hourFrom > hourTo) {
      issues.push({ path: "hourFrom", message: "Faixa de horário que cruza a meia-noite não é suportada" });
    }
  }

  if (issues.length > 0) return { ok: false, issues };

  const period = buildPeriod(from, to, timezone);
  return {
    ok: true,
    value: {
      ...period,
      timezone,
      unitId: q.unitId,
      serviceId: q.serviceId,
      priority: q.priority,
      priorityType: q.priorityType,
      statuses,
      hourFrom,
      hourTo,
      operatorId: q.operatorId,
      compare: q.compare,
      previous: q.compare === "previous" ? previousPeriod(from, to, timezone) : undefined,
    },
  };
}

/** Resumo dos filtros aplicados (meta.filtersApplied / cabeçalho do CSV). */
export function describeFilters(f: AnalyticsFilters): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  if (f.unitId) out.unitId = f.unitId;
  if (f.serviceId) out.serviceId = f.serviceId;
  if (f.priority !== "all") out.priority = f.priority;
  if (f.priorityType) out.priorityType = f.priorityType;
  if (f.statuses) out.status = f.statuses.join(",");
  if (f.hourFrom !== undefined) out.hour = `${f.hourFrom}-${f.hourTo}`;
  if (f.operatorId) out.operatorId = f.operatorId;
  if (f.compare !== "none") out.compare = f.compare;
  return out;
}

/** Chave do bucket (dia | semana ISO iniciando na segunda | mês) para uma data local YYYY-MM-DD. */
export type Granularity = "day" | "week" | "month";

export function bucketKey(ymd: string, g: Granularity): string {
  if (g === "day") return ymd;
  if (g === "month") return `${ymd.slice(0, 7)}-01`;
  const dow = new Date(ymdToUtcMs(ymd)).getUTCDay(); // 0=dom
  return addDays(ymd, -((dow + 6) % 7));
}

/** Todos os buckets (ordenados, sem lacunas) entre from e to. */
export function bucketsBetween(from: string, to: string, g: Granularity): string[] {
  const out: string[] = [];
  const total = diffDays(from, to);
  for (let i = 0; i <= total; i++) {
    const k = bucketKey(addDays(from, i), g);
    if (out[out.length - 1] !== k) out.push(k);
  }
  return out;
}
