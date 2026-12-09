import { describe, expect, it } from "vitest";
import { AuthCaches } from "./AuthCaches.ts";
import { TtlCache } from "./TtlCache.ts";

describe("TtlCache", () => {
  it("expira pelo TTL, remove por usuário e limpa", () => {
    let t = 0;
    const c = new TtlCache<string>(100, () => t);
    c.set("a", 1, "A");
    c.set("b", 2, "B");
    expect(c.get("a")).toBe("A");
    t = 101;
    expect(c.get("a")).toBeUndefined();
    c.set("c", 1, "C");
    c.set("d", 2, "D");
    c.deleteUser(1);
    expect(c.get("c")).toBeUndefined();
    expect(c.get("d")).toBe("D");
    c.clear();
    expect(c.get("d")).toBeUndefined();
  });

  it("teto de entradas: descarta a mais antiga", () => {
    const c = new TtlCache<number>(1000, () => 0, 2);
    c.set("a", 1, 1);
    c.set("b", 1, 2);
    c.set("c", 1, 3);
    expect(c.get("a")).toBeUndefined();
    expect(c.get("c")).toBe(3);
  });
});

describe("AuthCaches", () => {
  it("invalidateUser limpa estado e permissões só daquele usuário; invalidateAll limpa tudo", () => {
    const caches = new AuthCaches(() => 0);
    const state = { usuario: null, empresaAtiva: true, sessaoAtiva: true };
    caches.state.set("1:s", 1, state);
    caches.state.set("2:s", 2, state);
    caches.permissions.set("1:1:0", 1, new Set(["a"]));
    caches.invalidateUser(1);
    expect(caches.state.get("1:s")).toBeUndefined();
    expect(caches.permissions.get("1:1:0")).toBeUndefined();
    expect(caches.state.get("2:s")).toBe(state);
    caches.invalidateAll();
    expect(caches.state.get("2:s")).toBeUndefined();
  });
});
