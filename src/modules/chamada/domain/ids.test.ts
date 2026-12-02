import { describe, expect, it } from "vitest";
import { uniqueIds } from "./ids.ts";

describe("uniqueIds", () => {
  it("mantém inteiros positivos únicos na ordem de chegada; aceita string numérica", () => {
    expect(uniqueIds([3, 1, 3, "2", "2", 1])).toEqual([3, 1, 2]);
  });

  it("não-lista vira [] (string não é quebrada em dígitos); acima do int4 é descartado", () => {
    expect(uniqueIds("123")).toEqual([]);
    expect(uniqueIds(undefined)).toEqual([]);
    expect(uniqueIds([2_147_483_647, 2_147_483_648])).toEqual([2_147_483_647]);
  });

  it("descarta zero, negativos, frações, vazios, NaN e não-números", () => {
    expect(uniqueIds([0, -1, 1.5, "", " ", "abc", null, undefined, {}, NaN, 4])).toEqual([4]);
  });
});
