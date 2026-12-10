import { afterEach, describe, expect, it, vi } from "vitest";
import { ALL_ENTITLEMENTS, applyEntitlements, getEntitlements, registerEntitlementPort, resetEntitlementPort } from "./entitlements.ts";

afterEach(() => {
  resetEntitlementPort();
  vi.restoreAllMocks();
});

describe("entitlements (porta)", () => {
  it("padrão: all true (nada cortado)", async () => {
    expect(await getEntitlements(1)).toBe(ALL_ENTITLEMENTS);
  });

  it("applyEntitlements: all devolve o mesmo conjunto; senão intersecta", () => {
    const perms = new Set(["a.ler", "b.ler", "usuarios.ler"]);
    expect(applyEntitlements(perms, ALL_ENTITLEMENTS)).toBe(perms);
    expect([...applyEntitlements(perms, { all: false, version: 2, keys: new Set(["b.ler", "usuarios.ler", "c.ler"]) })].sort()).toEqual(["b.ler", "usuarios.ler"]);
    expect(applyEntitlements(perms, { all: false, version: 1, keys: new Set() }).size).toBe(0);
  });

  it("porta registrada é usada; erro => all true (fail-open) com log", async () => {
    registerEntitlementPort({ forEmpresa: async (id) => ({ all: false, version: id, keys: new Set(["x.ler"]) }) });
    expect(await getEntitlements(5)).toMatchObject({ all: false, version: 5 });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    registerEntitlementPort({ forEmpresa: async () => { throw new Error("falhou"); } });
    expect(await getEntitlements(5)).toBe(ALL_ENTITLEMENTS);
    expect(err).toHaveBeenCalled();
  });
});
