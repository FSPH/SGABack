/** Estatística pura (sem hono/prisma). Fonte única de médias/percentis do módulo de analytics. */

export function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

export function median(values: number[]): number | null {
  return percentile(values, 50);
}

/** Percentil R-7 (interpolação linear, igual ao percentile_cont do Postgres / Excel PERCENTILE.INC). p em 0..100. */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const clamped = Math.min(100, Math.max(0, p));
  const h = (sorted.length - 1) * (clamped / 100);
  const lo = Math.floor(h);
  const hi = Math.ceil(h);
  return sorted[lo] + (h - lo) * (sorted[hi] - sorted[lo]);
}

/** Amostra mínima para P90/P95: abaixo disso o percentil não é estatisticamente significativo. */
export const MIN_PERCENTILE_SAMPLE = 5;

export function p90(values: number[]): number | null {
  return values.length >= MIN_PERCENTILE_SAMPLE ? percentile(values, 90) : null;
}

export function p95(values: number[]): number | null {
  return values.length >= MIN_PERCENTILE_SAMPLE ? percentile(values, 95) : null;
}

export function max(values: number[]): number | null {
  if (values.length === 0) return null;
  let m = values[0];
  for (const v of values) if (v > m) m = v;
  return m;
}

/** Razão num/den; null quando den = 0 (nunca 0 enganoso). */
export function rate(num: number, den: number): number | null {
  return den > 0 ? num / den : null;
}

export interface SanitizedDurations {
  valid: number[];
  discardedNegative: number;
  discardedNull: number;
}

/** Descarta nulos/NaN e negativos (e conta); 0 é válido. */
export function sanitizeDurations(values: Array<number | null | undefined>): SanitizedDurations {
  const valid: number[] = [];
  let discardedNegative = 0;
  let discardedNull = 0;
  for (const v of values) {
    if (v === null || v === undefined || Number.isNaN(v)) discardedNull++;
    else if (v < 0) discardedNegative++;
    else valid.push(v);
  }
  return { valid, discardedNegative, discardedNull };
}

/** Arredonda para n casas (apresentação); preserva null. */
export function round(value: number | null, digits = 1): number | null {
  if (value === null) return null;
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

/** Fração (0..1) em percentual 0..100 com 1 casa; preserva null. */
export function pct(value: number | null): number | null {
  return value === null ? null : round(value * 100, 1);
}

/** Percentual 0..100 (1 casa) de num/den; null quando den = 0. */
export function ratePct(num: number, den: number): number | null {
  return pct(rate(num, den));
}
