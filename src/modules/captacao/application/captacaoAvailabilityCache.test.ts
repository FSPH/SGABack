import { describe, it, expect, afterEach } from "vitest";
import {
  AVAILABILITY_TTL_MS,
  availabilityCacheSize,
  getCachedAvailability,
  invalidateAvailability,
  setAvailabilityCacheClock,
  setCachedAvailability,
} from "./captacaoAvailabilityCache.ts";

let t = 0;

afterEach(() => {
  invalidateAvailability();
  setAvailabilityCacheClock(null);
});

describe("cache da disponibilidade pública", () => {
  it("guarda por slug+intervalo até o TTL (15 s)", () => {
    setAvailabilityCacheClock(() => t);
    t = 1_000;
    setCachedAvailability("a", "2026-11-03", "2026-11-03", 1, { v: 1 });
    expect(getCachedAvailability("a", "2026-11-03", "2026-11-03")).toEqual({ v: 1 });
    expect(getCachedAvailability("a", "2026-11-03", "2026-11-04")).toBeUndefined();
    expect(AVAILABILITY_TTL_MS).toBe(15_000);
    t = 1_000 + AVAILABILITY_TTL_MS - 1;
    expect(getCachedAvailability("a", "2026-11-03", "2026-11-03")).toEqual({ v: 1 });
    t = 1_000 + AVAILABILITY_TTL_MS;
    expect(getCachedAvailability("a", "2026-11-03", "2026-11-03")).toBeUndefined();
    expect(availabilityCacheSize()).toBe(0);
  });

  it("invalida por agenda (todas as faixas e slugs dela) ou tudo", () => {
    setCachedAvailability("a", "1", "1", 1, 1);
    setCachedAvailability("a", "1", "2", 1, 2);
    setCachedAvailability("slug-antigo", "1", "1", 1, 3);
    setCachedAvailability("b", "1", "1", 2, 4);
    invalidateAvailability(1);
    expect(availabilityCacheSize()).toBe(1);
    expect(getCachedAvailability("b", "1", "1")).toBe(4);
    invalidateAvailability(null);
    expect(availabilityCacheSize()).toBe(0);
  });

  it("teto de entradas: lotou, sai a mais antiga", () => {
    for (let i = 0; i < 1_001; i++) setCachedAvailability(`s${i}`, "1", "1", i, i);
    expect(availabilityCacheSize()).toBe(1_000);
    expect(getCachedAvailability("s0", "1", "1")).toBeUndefined();
    expect(getCachedAvailability("s1000", "1", "1")).toBe(1000);
    // Regravar a mesma chave não duplica
    setCachedAvailability("s1000", "1", "1", 1000, "novo");
    expect(availabilityCacheSize()).toBe(1_000);
    expect(getCachedAvailability("s1000", "1", "1")).toBe("novo");
  });
});
