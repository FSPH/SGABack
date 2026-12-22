import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPrismaMock } from "./test/prismaMock.ts";
import { agendaRow } from "./test/captacaoFixtures.ts";

// Composição real do app: CORS público x CORS com credentials, rotas públicas sem auth, logs redigidos.
let prismaMock: any = createPrismaMock();
vi.mock("./platform/db/prisma.ts", async () => ({
  db: () => prismaMock,
  dbUnscoped: (await import("./test/publicTenantFake.ts")).dbUnscopedFake,
}));
vi.mock("./modules/chamada/infra/realtime/websocket.ts", () => ({ broadcastUpdate: vi.fn(), isOperatorConnected: vi.fn() }));

const { createApp } = await import("./app.ts");
const { resetPublicRateLimits } = await import("./modules/captacao/http/routes/captacaoPublic.ts");
const { generateToken } = await import("./modules/captacao/infra/captacaoToken.ts");

const SITE = "https://hemocentro.example";
const SGA = "https://sga.example";
const ENV_KEYS = ["CORS_ORIGINS", "CAPTACAO_PUBLIC_ORIGINS", "NODE_ENV"] as const;
const saved: Record<string, string | undefined> = {};

const req = (path: string, init: RequestInit = {}) => createApp().request(path, init);

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  prismaMock = createPrismaMock();
  resetPublicRateLimits();
  process.env.CORS_ORIGINS = SGA;
  process.env.CAPTACAO_PUBLIC_ORIGINS = SITE;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  prismaMock.captacaoAgenda.findMany.mockResolvedValue([]);
  prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ publishedQuestionnaireId: null }));
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("rotas públicas da captação", () => {
  it("respondem sem token e sem chamar o barramento (fora do authMiddleware)", async () => {
    const list = await req("/api/public/captacao/e/padrao/agendas");
    expect(list.status).toBe(200);
    expect((await req("/api/public/captacao/e/padrao/agendas/doacao-sangue")).status).toBe(200);
    expect(fetch).not.toHaveBeenCalled();
    expect(list.headers.get("set-cookie")).toBeNull();
    expect(list.headers.get("cache-control")).toBe("no-store");
  });

  it("CORS: origem permitida recebe ACAO sem credentials", async () => {
    const res = await req("/api/public/captacao/agendas", { headers: { Origin: SITE } });
    expect(res.headers.get("access-control-allow-origin")).toBe(SITE);
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
  });

  it("CORS: origem não listada (inclusive a do próprio SGA) não recebe ACAO", async () => {
    for (const origin of ["https://evil.example", SGA]) {
      const res = await req("/api/public/captacao/agendas", { headers: { Origin: origin } });
      expect(res.headers.get("access-control-allow-origin"), origin).toBeNull();
    }
  });

  it("CORS: preflight do POST permitido para o site e negado para outra origem", async () => {
    const preflight = (origin: string) =>
      req("/api/public/captacao/agendas/doacao-sangue/agendamentos", {
        method: "OPTIONS",
        headers: { Origin: origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" },
      });
    const ok = await preflight(SITE);
    expect(ok.status).toBe(204);
    expect(ok.headers.get("access-control-allow-origin")).toBe(SITE);
    expect(ok.headers.get("access-control-allow-methods")).toContain("POST");
    expect(ok.headers.get("access-control-allow-credentials")).toBeNull();
    const denied = await preflight("https://evil.example");
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("CORS em produção sem CAPTACAO_PUBLIC_ORIGINS: fail-closed (sem fallback permissivo)", async () => {
    delete process.env.CAPTACAO_PUBLIC_ORIGINS;
    process.env.NODE_ENV = "production";
    const res = await req("/api/public/captacao/agendas", { headers: { Origin: SITE } });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("CORS fora de produção sem a env: permissivo (dev local)", async () => {
    delete process.env.CAPTACAO_PUBLIC_ORIGINS;
    const res = await req("/api/public/captacao/agendas", { headers: { Origin: "http://localhost:5173" } });
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
  });

  it("o token do doador não aparece no log de requisições", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(null);
    const token = generateToken();
    expect((await req(`/api/public/captacao/agendamentos/${token}`)).status).toBe(404);
    const logged = logSpy.mock.calls.flat().join("\n");
    expect(logged).toContain("/api/public/captacao/agendamentos/[redacted]");
    expect(logged).not.toContain(token);
  });

  it("o token também é redigido sob /e/<empresa>/ e as URLs antigas sem empresa (slug da agenda) não existem mais (404)", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(null);
    const token = generateToken();
    expect((await req(`/api/public/captacao/e/padrao/agendamentos/${token}`)).status).toBe(404);
    const logged = logSpy.mock.calls.flat().join("\n");
    expect(logged).toContain("/api/public/captacao/e/padrao/agendamentos/[redacted]");
    expect(logged).not.toContain(token);
    expect((await req("/api/public/captacao/agendas")).status).toBe(404);
    expect((await req("/api/public/captacao/agendas/doacao-sangue")).status).toBe(404);
    expect((await req("/api/public/captacao/e/outra/agendas")).status).toBe(404);
  });
});

describe("webhook da Evolution (respostas do WhatsApp)", () => {
  it("montado sem auth/CSRF: segredo errado => 401 mesmo com Origin estranha; a querystring (segredo) é redigida no log", async () => {
    const saved = process.env.EVOLUTION_WEBHOOK_SECRET;
    process.env.EVOLUTION_WEBHOOK_SECRET = "segredo-certo";
    try {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const res = await req("/api/webhooks/evolution?token=palpite-secreto", {
        method: "POST",
        headers: { "content-type": "application/json", Origin: "https://evil.example" },
        body: '{"event":"Message","data":{"Message":{"conversation":"sim 79999998888"}}}',
      });
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ code: "INVALID_SECRET" });
      const logged = logSpy.mock.calls.flat().join("\n");
      expect(logged).toContain("/api/webhooks/evolution?[redacted]");
      expect(logged).not.toContain("palpite-secreto");
      expect(logged).not.toContain("79999998888");
    } finally {
      if (saved === undefined) delete process.env.EVOLUTION_WEBHOOK_SECRET;
      else process.env.EVOLUTION_WEBHOOK_SECRET = saved;
    }
  });
});

describe("CSRF por Origin nas mutações autenticadas por cookie", () => {
  const EVIL = "https://evil.example";
  const post = (path: string, origin?: string, method = "POST") =>
    req(path, { method, headers: { "content-type": "application/json", ...(origin ? { Origin: origin } : {}) }, body: method === "DELETE" ? undefined : "{}" });

  it.each([
    ["POST", "/api/workflows"],
    ["PUT", "/api/workflows/1"],
    ["PATCH", "/api/workflows/1/steps/2"],
    ["DELETE", "/api/workflows/1"],
    ["POST", "/api/workflows/1/toggle"],
    ["POST", "/api/dashboard/summary"],
    ["POST", "/api/live"],
  ])("%s %s: Origin de outro site => 403; sem Origin e com Origin permitida seguem (auth => 401)", async (method, path) => {
    expect((await post(path, EVIL, method)).status).toBe(403);
    expect((await post(path, undefined, method)).status).toBe(401);
    expect((await post(path, SGA, method)).status).toBe(401);
  });

  it("rotas públicas de mutação NÃO usam o CSRF por Origin (POST /api/tickets do totem com Origin qualquer)", async () => {
    expect((await post("/api/tickets", EVIL)).status).not.toBe(403);
    expect((await post("/api/public/captacao/e/padrao/agendamentos", SITE)).status).not.toBe(403);
  });
});

describe("regressão: CORS das rotas existentes (com credentials)", () => {
  it("origem de CORS_ORIGINS mantém ACAO + Allow-Credentials em /api/admin e /api/tickets", async () => {
    for (const path of ["/api/admin/units", "/api/tickets/1"]) {
      const res = await req(path, { method: "OPTIONS", headers: { Origin: SGA, "Access-Control-Request-Method": "GET" } });
      expect(res.headers.get("access-control-allow-origin"), path).toBe(SGA);
      expect(res.headers.get("access-control-allow-credentials"), path).toBe("true");
    }
  });

  it("origem do site público NÃO ganha CORS com credentials nas rotas autenticadas", async () => {
    process.env.NODE_ENV = "production";
    const res = await req("/api/admin/units", { method: "OPTIONS", headers: { Origin: SITE, "Access-Control-Request-Method": "GET" } });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("rotas admin continuam exigindo autenticação", async () => {
    expect((await req("/api/admin/units")).status).toBe(401);
    expect((await req("/api/admin/captacao/agendas")).status).toBe(401);
  });

  it("health e 404 inalterados", async () => {
    expect((await req("/health")).status).toBe(200);
    expect((await req("/api/nao-existe")).status).toBe(404);
  });
});
