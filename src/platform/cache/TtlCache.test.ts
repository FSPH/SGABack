import { describe, expect, it } from "vitest";
import { TtlCache } from "./TtlCache.ts";

describe("TtlCache", () => {
  it("expira pelo TTL, remove por dono e limpa", () => {
    let t = 0;
    const c = new TtlCache<string>(100, () => t);
    c.set("a", 1, "A");
    c.set("b", 2, "B");
    expect(c.get("a")).toBe("A");
    t = 101;
    expect(c.get("a")).toBeUndefined();
    c.set("c", 1, "C");
    c.set("d", 2, "D");
    c.deleteOwner(1);
    expect(c.get("c")).toBeUndefined();
    expect(c.get("d")).toBe("D");
    c.clear();
    expect(c.get("d")).toBeUndefined();
  });

  it("getStale devolve a entrada vencida (o get não)", () => {
    let t = 0;
    const c = new TtlCache<string>(100, () => t);
    c.set("a", 1, "A");
    t = 500;
    expect(c.get("a")).toBeUndefined();
    expect(c.getStale("a")).toBe("A");
    expect(c.getStale("nunca")).toBeUndefined();
  });

  it("teto de entradas: descarta a mais antiga; regravar a mesma chave não descarta outra", () => {
    const c = new TtlCache<number>(1000, () => 0, 2);
    c.set("a", 1, 1);
    c.set("b", 1, 2);
    c.set("b", 1, 22);
    expect(c.get("a")).toBe(1);
    c.set("c", 1, 3);
    expect(c.get("a")).toBeUndefined();
    expect(c.get("b")).toBe(22);
    expect(c.get("c")).toBe(3);
  });
});
