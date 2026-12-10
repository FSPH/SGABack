import { describe, expect, it } from "vitest";
import { AuthCaches } from "./AuthCaches.ts";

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
