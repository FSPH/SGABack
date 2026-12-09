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

describe("app: identidade montada, mas inerte no modo barramento (padrão)", () => {
  it("rotas de identidade respondem 404 sem AUTH_MODE=local", async () => {
    delete process.env.AUTH_MODE;
    const app = createApp();
    for (const [m, p] of [["POST", "/api/auth/login"], ["GET", "/api/auth/me"], ["POST", "/api/auth/refresh"], ["POST", "/api/platform/auth/login"], ["GET", "/api/platform/empresas"], ["GET", "/api/admin/usuarios"], ["GET", "/api/admin/roles"], ["GET", "/api/admin/permissoes"], ["GET", "/api/admin/auditoria"]]) {
      const res = await app.request(p, { method: m, headers: { "content-type": "application/json" }, body: m === "POST" ? "{}" : undefined });
      expect(res.status, `${m} ${p}`).toBe(404);
    }
  });

  it("/api/auth/* e /api/platform/* passam pelo csrfOriginGuard (Origin fora da allowlist => 403)", async () => {
    process.env.CORS_ORIGINS = "http://app.test";
    const app = createApp();
    for (const p of ["/api/auth/login", "/api/auth/logout", "/api/platform/auth/login", "/api/platform/empresas"]) {
      const res = await app.request(p, { method: "POST", headers: { origin: "http://evil.test", "content-type": "application/json" }, body: "{}" });
      expect(res.status, p).toBe(403);
    }
  });
});
