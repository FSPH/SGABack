import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import authMiddleware from "./authMiddleware.ts";
import { clearAuthProviders, registerAuthProvider, type AuthProvider, type AuthResult } from "./authPort.ts";
import { barramentoProvider } from "./providers/barramentoProvider.ts";
import { currentEmpresaId, hasTenantContext } from "../tenant/tenantContext.ts";

const provider = (result: AuthResult | (() => never)): AuthProvider => ({
  mode: "barramento",
  authenticate: async () => (typeof result === "function" ? result() : result),
});

const ctx = (over = {}) => ({
  userId: 1, empresaId: 42, permissions: new Set<string>(), isSuperAdmin: false, displayName: "x", source: "barramento" as const, ...over,
});

function build() {
  const app = new Hono<any>();
  app.get("/x", authMiddleware, (c: any) =>
    c.json({ auth: c.get("auth"), user: c.get("user"), validated: c.get("authValidated"), extra: c.get("extra"), empresa: hasTenantContext() ? currentEmpresaId() : null }),
  );
  return app;
}

describe("authMiddleware (orquestrador)", () => {
  const originalMode = process.env.AUTH_MODE;
  beforeEach(() => {
    clearAuthProviders();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    registerAuthProvider(barramentoProvider);
    if (originalMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = originalMode;
    vi.restoreAllMocks();
  });

  it("ok: grava auth + chaves legadas, aplica headers, abre o contexto de tenant e chama afterResponse com o status final", async () => {
    const afterResponse = vi.fn();
    registerAuthProvider(provider({
      kind: "ok",
      context: ctx(),
      headers: [{ name: "x-new-token", value: "n" }, { name: "Set-Cookie", value: "a=1", append: true }, { name: "Set-Cookie", value: "b=2", append: true }],
      contextVars: { user: { id: 1 }, extra: "e" },
      afterResponse,
    }));
    const res = await build().request("/x");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-new-token")).toBe("n");
    expect(res.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    const body = await res.json();
    expect(body).toMatchObject({ user: { id: 1 }, validated: true, extra: "e", empresa: 42 });
    expect(body.auth.userId).toBe(1);
    expect(afterResponse).toHaveBeenCalledWith({ status: 200 });
  });

  it("super-admin (empresaId null) roda SEM contexto de tenant (db escopado falha fechado)", async () => {
    registerAuthProvider(provider({ kind: "ok", context: ctx({ empresaId: null, isSuperAdmin: true }) }));
    const res = await build().request("/x");
    expect(res.status).toBe(200);
    expect((await res.json()).empresa).toBeNull();
  });

  it("o contexto de tenant não vaza para fora da requisição", async () => {
    registerAuthProvider(provider({ kind: "ok", context: ctx() }));
    await build().request("/x");
    expect(hasTenantContext()).toBe(false);
  });

  it("unauthenticated: status do provider (padrão 401) e headers", async () => {
    registerAuthProvider(provider({ kind: "unauthenticated", message: "no", headers: [{ name: "x-new-token", value: "t" }] }));
    const res = await build().request("/x");
    expect(res.status).toBe(401);
    expect(res.headers.get("x-new-token")).toBe("t");
    expect(await res.json()).toEqual({ message: "no" });

    registerAuthProvider(provider({ kind: "unauthenticated", message: "grande", status: 413 }));
    expect((await build().request("/x")).status).toBe(413);
  });

  it("unavailable => 503", async () => {
    registerAuthProvider(provider({ kind: "unavailable" }));
    const res = await build().request("/x");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ message: "Serviço de autenticação indisponível." });
    registerAuthProvider(provider({ kind: "unavailable", message: "m" }));
    expect(await (await build().request("/x")).json()).toEqual({ message: "m" });
  });

  it("AUTH_MODE sem provider registrado (ex.: local antes da fatia 3) => 503, nunca libera", async () => {
    registerAuthProvider(provider({ kind: "ok", context: ctx() }));
    process.env.AUTH_MODE = "local";
    expect((await build().request("/x")).status).toBe(503);
  });

  it("provider que lança => 503", async () => {
    registerAuthProvider(provider(() => { throw new Error("boom"); }));
    expect((await build().request("/x")).status).toBe(503);
  });

  it("requisição já validada pula o provider", async () => {
    const authenticate = vi.fn();
    registerAuthProvider({ mode: "barramento", authenticate });
    const app = new Hono<any>();
    app.get("/x", async (c, next) => { c.set("authValidated", true); await next(); }, authMiddleware, (c) => c.json({ ok: true }));
    expect((await app.request("/x")).status).toBe(200);
    expect(authenticate).not.toHaveBeenCalled();
  });
});
