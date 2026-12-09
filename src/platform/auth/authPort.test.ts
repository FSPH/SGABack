import { describe, it, expect, beforeEach } from "vitest";
import { clearAuthProviders, getAuthMode, getAuthProvider, registerAuthProvider, type AuthProvider } from "./authPort.ts";

const fake = (mode: "local" | "barramento"): AuthProvider => ({ mode, authenticate: async () => ({ kind: "unavailable" }) });

describe("authPort", () => {
  const original = process.env.AUTH_MODE;
  beforeEach(() => {
    clearAuthProviders();
    delete process.env.AUTH_MODE;
  });
  const restore = () => {
    if (original === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = original;
  };

  it("padrão é barramento; aceita local/barramento (case e espaços)", () => {
    expect(getAuthMode({})).toBe("barramento");
    expect(getAuthMode({ AUTH_MODE: "  " })).toBe("barramento");
    expect(getAuthMode({ AUTH_MODE: "LOCAL" })).toBe("local");
    expect(getAuthMode({ AUTH_MODE: " barramento " })).toBe("barramento");
  });

  it("valor desconhecido lança (nunca cai em outro modo)", () => {
    expect(() => getAuthMode({ AUTH_MODE: "ldap" })).toThrow(/AUTH_MODE inválido/);
  });

  it("getAuthProvider devolve o provider do modo ativo", () => {
    const b = fake("barramento");
    const l = fake("local");
    registerAuthProvider(b);
    registerAuthProvider(l);
    expect(getAuthProvider()).toBe(b);
    process.env.AUTH_MODE = "local";
    expect(getAuthProvider()).toBe(l);
    restore();
  });

  it("modo sem provider registrado lança", () => {
    process.env.AUTH_MODE = "local";
    expect(() => getAuthProvider()).toThrow(/Nenhum AuthProvider/);
    restore();
  });
});
