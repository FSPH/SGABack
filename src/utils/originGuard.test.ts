import { describe, it, expect, vi, afterEach } from "vitest";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { csrfOriginGuard, corsOrigin, isAllowedHttpOrigin } from "./originGuard.ts";
import { errorHandler } from "./errorHandler.ts";

function buildApp() {
  const app = new Hono();
  app.use("/api/*", cors({ origin: corsOrigin, credentials: true }));
  app.use("/api/admin/*", csrfOriginGuard);
  app.use("/api/operator/*", csrfOriginGuard);
  app.all("/api/admin/x", (c) => c.json({ ok: true }));
  app.all("/api/operator/x", (c) => c.json({ ok: true }));
  app.all("/api/tickets", (c) => c.json({ ok: true }));
  return app;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("CORS/CSRF por Origin", () => {
  it("produção sem CORS_ORIGINS: só same-host", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CORS_ORIGINS", "");
    expect(isAllowedHttpOrigin("https://a.com", "a.com")).toBe(true);
    expect(isAllowedHttpOrigin("https://evil.com", "a.com")).toBe(false);
  });

  it("com CORS_ORIGINS: lista (normalizada) + same-host; permite file:// quando listado", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CORS_ORIGINS", "https://Front.com/, file://");
    expect(isAllowedHttpOrigin("https://front.com", "api.com")).toBe(true);
    expect(isAllowedHttpOrigin("file://", "api.com")).toBe(true);
    expect(isAllowedHttpOrigin("https://evil.com", "api.com")).toBe(false);
    expect(isAllowedHttpOrigin("https://api.com", "api.com")).toBe(true);
  });

  it("fora de produção sem env permanece permissivo (dev com proxy)", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("CORS_ORIGINS", "");
    expect(isAllowedHttpOrigin("http://localhost:5173", "172.0.0.1:3001")).toBe(true);
  });

  it("CORS: reflete só origens permitidas", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CORS_ORIGINS", "https://front.com");
    const app = buildApp();
    const ok = await app.request("/api/tickets", { headers: { origin: "https://front.com", host: "api.com" } });
    expect(ok.headers.get("access-control-allow-origin")).toBe("https://front.com");
    const bad = await app.request("/api/tickets", { headers: { origin: "https://evil.com", host: "api.com" } });
    expect(bad.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("403 em mutação com Origin não permitida em /api/admin e /api/operator", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CORS_ORIGINS", "https://front.com");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const app = buildApp();
    for (const path of ["/api/admin/x", "/api/operator/x"]) {
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        const res = await app.request(path, { method, headers: { origin: "https://evil.com", host: "api.com" } });
        expect(res.status).toBe(403);
      }
    }
  });

  it("aceita mutação same-host, da lista, sem Origin e leitura (GET); não afeta /api/tickets", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CORS_ORIGINS", "https://front.com");
    const app = buildApp();
    const h = (origin?: string) => ({ host: "api.com", ...(origin ? { origin } : {}) });
    expect((await app.request("/api/admin/x", { method: "POST", headers: h("https://api.com") })).status).toBe(200);
    expect((await app.request("/api/admin/x", { method: "POST", headers: h("https://front.com") })).status).toBe(200);
    expect((await app.request("/api/admin/x", { method: "POST", headers: h() })).status).toBe(200);
    expect((await app.request("/api/admin/x", { method: "GET", headers: h("https://evil.com") })).status).toBe(200);
    expect((await app.request("/api/tickets", { method: "POST", headers: h("https://evil.com") })).status).toBe(200);
  });
});

describe("errorHandler", () => {
  const run = async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const app = new Hono();
    app.get("/x", () => {
      throw new Error("detalhe interno do banco");
    });
    app.onError(errorHandler);
    const res = await app.request("/x");
    return { status: res.status, body: await res.json() };
  };

  it("produção: mensagem genérica (detalhe só no log)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const { status, body } = await run();
    expect(status).toBe(500);
    expect(body.error).toBe("Erro interno do servidor");
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("detalhe interno do banco"));
  });

  it("fora de produção mantém a mensagem original", async () => {
    vi.stubEnv("NODE_ENV", "development");
    expect((await run()).body.error).toBe("detalhe interno do banco");
  });
});
