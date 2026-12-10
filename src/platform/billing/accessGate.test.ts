import { afterEach, describe, expect, it, vi } from "vitest";
import { ALLOW_ALL, billingStateHeader, blockedBody, checkAccess, getAccessGate, isBlocked, registerAccessGate, resetAccessGate, type AccessDecision } from "./accessGate.ts";

afterEach(() => {
  resetAccessGate();
  vi.restoreAllMocks();
});

const bloqueada: AccessDecision = { allowed: false, state: "SUSPENSA", code: "BILLING_SUSPENDED", message: "Acesso suspenso" };

describe("accessGate (porta)", () => {
  it("padrão é permissivo", async () => {
    expect(await checkAccess(1, "operacao")).toBe(ALLOW_ALL);
    expect(await getAccessGate().check(1, "publico")).toEqual({ allowed: true, state: null });
  });

  it("usa o gate registrado e devolve a decisão", async () => {
    registerAccessGate({ check: async () => bloqueada });
    const d = await checkAccess(7, "admin_escrita");
    expect(isBlocked(d)).toBe(true);
    expect(blockedBody(d as never)).toEqual({ error: "Acesso suspenso", message: "Acesso suspenso", code: "BILLING_SUSPENDED", state: "SUSPENSA" });
  });

  it("NUNCA lança: erro do gate vira liberado (fail-open) com log", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    registerAccessGate({ check: async () => { throw new Error("banco fora"); } });
    expect(await checkAccess(7, "operacao")).toBe(ALLOW_ALL);
    expect(err).toHaveBeenCalledWith(expect.stringContaining("empresa=7"));
    registerAccessGate({ check: () => { throw new Error("síncrono"); } });
    expect(await checkAccess(7, "operacao")).toBe(ALLOW_ALL);
  });

  it("X-Billing-State só em estados diferentes de ATIVA (e some com o gate desligado)", () => {
    expect(billingStateHeader({ allowed: true, state: null })).toBeNull();
    expect(billingStateHeader({ allowed: true, state: "ATIVA" })).toBeNull();
    expect(billingStateHeader({ allowed: true, state: "AVISO" })).toBe("AVISO");
    expect(billingStateHeader({ allowed: true, state: "ISENTA" })).toBe("ISENTA");
    expect(billingStateHeader(bloqueada)).toBe("SUSPENSA");
  });
});
