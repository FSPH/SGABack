import { describe, it, expect } from "vitest";
import { max, mean, median, p90, p95, pct, percentile, rate, ratePct, round, sanitizeDurations } from "./stats.ts";

describe("stats", () => {
  it("[1,2,3,4,5]: média 3, mediana 3, P90 4,6 (R-7), P95 4,8", () => {
    const v = [1, 2, 3, 4, 5];
    expect(mean(v)).toBe(3);
    expect(median(v)).toBe(3);
    expect(p90(v)).toBeCloseTo(4.6, 10);
    expect(p95(v)).toBeCloseTo(4.8, 10);
    expect(max(v)).toBe(5);
  });

  it("não depende da ordem de entrada e não muta o array", () => {
    const v = [5, 1, 4, 2, 3];
    expect(median(v)).toBe(3);
    expect(v).toEqual([5, 1, 4, 2, 3]);
  });

  it("mediana par interpola; um elemento devolve ele mesmo", () => {
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(percentile([7], 90)).toBe(7);
  });

  it("vazio => null (nunca 0 enganoso)", () => {
    expect(mean([])).toBeNull();
    expect(median([])).toBeNull();
    expect(percentile([], 50)).toBeNull();
    expect(max([])).toBeNull();
  });

  it("P90/P95 exigem amostra >= 5", () => {
    expect(p90([1, 2, 3, 4])).toBeNull();
    expect(p95([1, 2, 3, 4])).toBeNull();
    expect(p90([1, 2, 3, 4, 5])).not.toBeNull();
    expect(median([1])).toBe(1);
  });

  it("rate: den 0 => null", () => {
    expect(rate(0, 0)).toBeNull();
    expect(rate(1, 0)).toBeNull();
    expect(rate(0, 4)).toBe(0);
    expect(rate(1, 4)).toBe(0.25);
  });

  it("sanitizeDurations descarta nulos e negativos (contando) e mantém 0", () => {
    const r = sanitizeDurations([0, 5, -1, null, undefined, NaN, 2.5]);
    expect(r.valid).toEqual([0, 5, 2.5]);
    expect(r.discardedNegative).toBe(1);
    expect(r.discardedNull).toBe(3);
  });

  it("round preserva null", () => {
    expect(round(null)).toBeNull();
    expect(round(1.2345, 2)).toBe(1.23);
  });
});

describe("pct / ratePct (percentual 0..100, 1 casa)", () => {
  it("converte fração em percentual com 1 casa e preserva null", () => {
    expect(pct(0.426)).toBe(42.6);
    expect(pct(1)).toBe(100);
    expect(pct(0)).toBe(0);
    expect(pct(null)).toBeNull();
  });

  it("ratePct = pct(rate): 426/1000 -> 42,6; 1/3 -> 33,3; den 0 -> null", () => {
    expect(ratePct(426, 1000)).toBe(42.6);
    expect(ratePct(1, 3)).toBe(33.3);
    expect(ratePct(0, 0)).toBeNull();
  });
});
