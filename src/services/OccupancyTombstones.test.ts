import { describe, it, expect, beforeEach } from "vitest";
import { setTombstone, getTombstone, clearTombstone, clearAllTombstones } from "./OccupancyTombstones.ts";

beforeEach(() => clearAllTombstones());

describe("OccupancyTombstones", () => {
  it("guarda e devolve a lápide por sala+operador", () => {
    setTombstone(1, 2, "released", 1000);
    expect(getTombstone(1, 2, 1000)?.reason).toBe("released");
    expect(getTombstone(1, 3, 1000)).toBeNull();
    expect(getTombstone(2, 2, 1000)).toBeNull();
  });

  it("expira após 5 minutos", () => {
    setTombstone(1, 2, "expired", 0);
    expect(getTombstone(1, 2, 5 * 60_000 - 1)).not.toBeNull();
    expect(getTombstone(1, 2, 5 * 60_000)).toBeNull();
  });

  it("clearTombstone remove a lápide", () => {
    setTombstone(1, 2, "released");
    clearTombstone(1, 2);
    expect(getTombstone(1, 2)).toBeNull();
  });

  it("purga lápides vencidas ao atingir o limite de entradas", () => {
    setTombstone(0, 0, "released", 0);
    for (let i = 1; i < 5000; i++) setTombstone(i, i, "released", 10 * 60_000);
    setTombstone(9999, 9999, "released", 10 * 60_000);
    expect(getTombstone(0, 0, 10 * 60_000)).toBeNull();
    expect(getTombstone(9999, 9999, 10 * 60_000)).not.toBeNull();
  });
});
