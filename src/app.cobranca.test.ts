import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./platform/db/prisma.ts", () => ({ db: () => ({}), dbUnscoped: () => ({}) }));
vi.mock("./modules/chamada/infra/realtime/websocket.ts", () => ({ broadcastUpdate: vi.fn(), isOperatorConnected: vi.fn() }));

const { createApp } = await import("./app.ts");
const envBackup = { ...process.env };

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  process.env = { ...envBackup };
  vi.restoreAllMocks();
});

describe("app: cobrança montada em /api/platform/billing (antes de /api/platform)", () => {
  it("responde pela cadeia de auth da cobrança: sem credencial => 401 (não 404 da identidade), em todas as rotas", async () => {
    delete process.env.AUTH_MODE;
    const app = createApp();
    for (const [m, p] of [["GET", "/api/platform/billing/modulos"], ["POST", "/api/platform/billing/modulos"], ["PUT", "/api/platform/billing/modulos/1"], ["GET", "/api/platform/billing/modulos/1/precos"], ["POST", "/api/platform/billing/modulos/1/precos"], ["GET", "/api/platform/billing/regua"], ["PUT", "/api/platform/billing/regua"]]) {
      const res = await app.request(p, { method: m, headers: { "content-type": "application/json" }, body: m === "GET" ? undefined : "{}" });
      expect(res.status, `${m} ${p}`).toBe(401);
    }
  });

  it("passa pelo csrfOriginGuard de /api/platform/* (Origin fora da allowlist => 403)", async () => {
    process.env.CORS_ORIGINS = "http://app.test";
    const app = createApp();
    const res = await app.request("/api/platform/billing/modulos", { method: "POST", headers: { origin: "http://evil.test", "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(403);
  });

  it("não atrapalha a identidade: /api/platform/empresas segue 404 no modo barramento", async () => {
    delete process.env.AUTH_MODE;
    const res = await createApp().request("/api/platform/empresas");
    expect(res.status).toBe(404);
  });
});

describe("app: assinatura da empresa em /api/admin/assinatura (antes de /api/admin)", () => {
  const ROTAS = [["GET", ""], ["GET", "/faturas"], ["GET", "/modulos"], ["POST", "/checkout"], ["POST", "/portal"], ["PUT", "/modulos"]];

  it("responde pela cadeia de auth da cobrança: sem credencial => 401 em todas (não 404 do router admin da Chamada)", async () => {
    delete process.env.AUTH_MODE;
    const app = createApp();
    for (const [m, p] of ROTAS) {
      const res = await app.request(`/api/admin/assinatura${p}`, { method: m, headers: { "content-type": "application/json" }, body: m === "GET" ? undefined : "{}" });
      expect(res.status, `${m} ${p}`).toBe(401);
    }
  });

  it("passa pelo csrfOriginGuard de /api/admin/* (mutação com Origin fora da allowlist => 403)", async () => {
    process.env.CORS_ORIGINS = "http://app.test";
    const app = createApp();
    for (const [m, p] of ROTAS.filter(([m]) => m !== "GET")) {
      const res = await app.request(`/api/admin/assinatura${p}`, { method: m, headers: { origin: "http://evil.test", "content-type": "application/json" }, body: "{}" });
      expect(res.status, `${m} ${p}`).toBe(403);
    }
  });
});

describe("app: webhook do Stripe em /api/webhooks/stripe (sem auth, fora do CSRF)", () => {
  it("não exige autenticação: sem integração configurada responde 503 do próprio webhook (não 401 nem 404)", async () => {
    delete process.env.AUTH_MODE;
    const res = await createApp().request("/api/webhooks/stripe", { method: "POST", headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=abc" }, body: "{}" });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "BILLING_UNAVAILABLE" });
  });

  it("NÃO passa pelo csrfOriginGuard: Origin fora da allowlist não gera 403 (o Stripe não é navegador)", async () => {
    process.env.CORS_ORIGINS = "http://app.test";
    const res = await createApp().request("/api/webhooks/stripe", { method: "POST", headers: { origin: "http://evil.test", "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(503);
  });

  it("só aceita POST", async () => {
    const res = await createApp().request("/api/webhooks/stripe");
    expect(res.status).toBe(404);
  });
});
