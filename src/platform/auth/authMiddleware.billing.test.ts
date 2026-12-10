import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import authMiddleware from "./authMiddleware.ts";
import { clearAuthProviders, registerAuthProvider, type AuthProvider } from "./authPort.ts";
import { barramentoProvider } from "./providers/barramentoProvider.ts";
import { registerAccessGate, resetAccessGate, type AccessDecision, type BillingSurface } from "../billing/accessGate.ts";

const ctx = (over = {}) => ({ userId: 1, empresaId: 42, permissions: new Set<string>(), isSuperAdmin: false, displayName: "x", source: "barramento" as const, ...over });
const afterResponse = vi.fn();
const provider = (over = {}): AuthProvider => ({ mode: "barramento", authenticate: async () => ({ kind: "ok", context: ctx(over), afterResponse }) });

const checks: Array<[number, BillingSurface]> = [];
const decide = (fn: (surface: BillingSurface) => AccessDecision) => registerAccessGate({ check: async (id, s) => (checks.push([id, s]), fn(s)) });
const app = new Hono<any>();
app.all("/api/*", authMiddleware, (c) => c.json({ ok: true }));

beforeEach(() => {
  clearAuthProviders();
  checks.length = 0;
  afterResponse.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  registerAuthProvider(barramentoProvider);
  resetAccessGate();
  vi.restoreAllMocks();
});

describe("authMiddleware: gate de cobrança", () => {
  it("bloqueado => 402 {code,state,message} + X-Billing-State; a rota não executa", async () => {
    registerAuthProvider(provider());
    decide(() => ({ allowed: false, state: "SUSPENSA", code: "BILLING_SUSPENDED", message: "Acesso suspenso" }));
    const res = await app.request("/api/admin/units", { method: "POST" });
    expect(res.status).toBe(402);
    expect(res.headers.get("x-billing-state")).toBe("SUSPENSA");
    expect(await res.json()).toMatchObject({ code: "BILLING_SUSPENDED", state: "SUSPENSA", message: "Acesso suspenso" });
    expect(checks).toEqual([[42, "admin_escrita"]]);
    expect(afterResponse).not.toHaveBeenCalled();
  });

  it("liberado em estado não-ATIVA: segue e devolve o header (AVISO); ATIVA não leva header", async () => {
    registerAuthProvider(provider());
    decide(() => ({ allowed: true, state: "AVISO" }));
    const aviso = await app.request("/api/admin/units");
    expect(aviso.status).toBe(200);
    expect(aviso.headers.get("x-billing-state")).toBe("AVISO");
    decide(() => ({ allowed: true, state: "ATIVA" }));
    expect((await app.request("/api/admin/units")).headers.get("x-billing-state")).toBeNull();
  });

  it("a superfície vem do caminho/método", async () => {
    registerAuthProvider(provider());
    decide(() => ({ allowed: true, state: null }));
    await app.request("/api/auth/me");
    await app.request("/api/operator/call-next", { method: "POST" });
    await app.request("/api/admin/units");
    expect(checks.map(([, s]) => s)).toEqual(["auth_assinatura", "operacao", "admin_leitura"]);
  });

  it("super-admin (empresaId null) nunca passa pelo gate", async () => {
    registerAuthProvider(provider({ empresaId: null, isSuperAdmin: true }));
    decide(() => ({ allowed: false, state: "CORTADA", code: "BILLING_SUSPENDED", message: "x" }));
    expect((await app.request("/api/platform/billing/modulos")).status).toBe(200);
    expect(checks).toHaveLength(0);
  });

  it("gate que lança => liberado (fail-open)", async () => {
    registerAuthProvider(provider());
    registerAccessGate({ check: async () => { throw new Error("banco fora"); } });
    expect((await app.request("/api/admin/units")).status).toBe(200);
  });
});
