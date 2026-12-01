const INT4_MAX = 2_147_483_647;

/**
 * Ids inteiros positivos (até o máximo de int4), sem repetição, na ordem em que chegaram; o resto é descartado.
 * Não-lista => []. Linear (Set).
 */
export function uniqueIds(values: unknown): number[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<number>();
  for (const v of values) {
    const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
    if (typeof n === "number" && Number.isInteger(n) && n > 0 && n <= INT4_MAX) seen.add(n);
  }
  return [...seen];
}
