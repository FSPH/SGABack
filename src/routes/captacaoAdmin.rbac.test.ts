import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPrismaMock } from "../test/prismaMock.ts";
import { agendaRow } from "../test/captacaoFixtures.ts";

// Integração de RBAC com a ORDEM DE MONTAGEM REAL (createApp): authMiddleware e requireAdmin reais
// (a captação exige administrador em todas as rotas, inclusive leituras);
// só o barramento (fetch) e a persistência são simulados.
let prismaMock: any = createPrismaMock();
vi.mock("../lib/prisma.ts", () => ({ db: () => prismaMock }));
vi.mock("../lib/websocket.ts", () => ({ broadcastUpdate: vi.fn(), isOperatorConnected: vi.fn() }));

const { createApp } = await import("../app.ts");
const { clearAdminCache } = await import("../utils/requireAdmin.ts");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const TOKEN = `h.${Buffer.from(JSON.stringify({ groups_ids: [3] })).toString("base64url")}.s`;

function stubBarramento(links: unknown[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).includes("/auth/validar")) return json({ user: { id: 7, groups_ids: [3] } });
      if (String(url).includes("/permissionsLinksGroups/byGroup/")) return json(links);
      return json({}); // auditoria
    }),
  );
}

const appAccessLinks = [{ id_application: 9, path: "/captacao" }];
const adminLinks = [{ id_application: 9, path: "/admin" }];

const call = (method: string, path: string, opts: { token?: string | null; origin?: string; body?: unknown } = {}) => {
  const token = opts.token === undefined ? TOKEN : opts.token;
  return createApp().request(`/api/admin${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(opts.origin ? { Origin: opts.origin } : {}),
    },
    body: ["GET", "HEAD"].includes(method) ? undefined : JSON.stringify(opts.body ?? {}),
  });
};

beforeEach(() => {
  prismaMock = createPrismaMock();
  clearAdminCache();
  process.env.URL_AUTH_BARRAMENTO = "http://barramento.local";
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  prismaMock.captacaoAgenda.findMany.mockResolvedValue([]);
  prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow());
  prismaMock.unit.findUnique.mockResolvedValue({ id: 1, isActive: true });
  prismaMock.service.findUnique.mockResolvedValue({ id: 2, unitId: 1, isActive: true });
  prismaMock.captacaoAgenda.create.mockImplementation(async ({ data }: any) => ({ id: 3, ...agendaRow(), ...data }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.CORS_ORIGINS;
});

const validAgenda = {
  slug: "doacao", name: "Doação", unitId: 1, serviceId: 2, slotIntervalMinutes: 30, slotCapacity: 2, consentVersion: "v1",
};

describe("/api/admin/captacao RBAC (authMiddleware + requireAdmin)", () => {
  it("sem token: 401 em leitura e mutação", async () => {
    stubBarramento(adminLinks);
    expect((await call("GET", "/captacao/agendas", { token: null })).status).toBe(401);
    expect((await call("POST", "/captacao/agendas", { token: null, body: validAgenda })).status).toBe(401);
    expect(prismaMock.captacaoAgenda.findMany).not.toHaveBeenCalled();
  });

  it("usuário sem nenhum link da aplicação: 403", async () => {
    stubBarramento([{ id_application: 1, path: "/outra" }]);
    for (const [m, p] of [["GET", "/captacao/agendas"], ["POST", "/captacao/agendas"], ["GET", "/captacao/agendamentos/1"]]) {
      const res = await call(m, p, { body: validAgenda });
      expect(res.status, `${m} ${p}`).toBe(403);
      expect((await res.json()).error).toBe("Acesso restrito a administradores");
    }
    expect(prismaMock.captacaoAgenda.create).not.toHaveBeenCalled();
  });

  it("menor privilégio: acesso à aplicação SEM /admin => 403 também nas LEITURAS (PII e dados de saúde)", async () => {
    stubBarramento(appAccessLinks);
    const routes: Array<[string, string]> = [
      ["GET", "/captacao/agendas"],
      ["GET", "/captacao/agendas/1"],
      ["GET", "/captacao/agendas/1/agendamentos"],
      ["GET", "/captacao/agendamentos/1"],
      ["POST", "/captacao/agendas"],
      ["DELETE", "/captacao/agendamentos/1"],
      ["POST", "/captacao/emails/1/reenviar"],
    ];
    for (const [m, p] of routes) {
      const res = await call(m, p, { body: validAgenda });
      expect(res.status, `${m} ${p}`).toBe(403);
    }
    expect(prismaMock.captacaoAgenda.findMany).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgendamento.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgenda.create).not.toHaveBeenCalled();
  });

  it("administrador: 200/201", async () => {
    stubBarramento(adminLinks);
    expect((await call("GET", "/captacao/agendas")).status).toBe(200);
    expect((await call("GET", "/captacao/agendas/1")).status).toBe(200);
    expect((await call("POST", "/captacao/agendas", { body: validAgenda })).status).toBe(201);
  });

  it("regressão: montar a captação antes não abre o resto de /api/admin para quem não é admin", async () => {
    stubBarramento(appAccessLinks);
    expect((await call("GET", "/settings")).status).toBe(403);
    expect((await call("POST", "/units")).status).toBe(403);
    // Path inexistente na captação cai na cadeia do admin (requireAdmin), não vaza 404 antes da auth
    expect((await call("GET", "/captacao/nao-existe")).status).toBe(403);
  });

  it("CSRF: mutação com Origin fora da allowlist => 403 antes da auth", async () => {
    process.env.CORS_ORIGINS = "https://sga.example";
    stubBarramento(adminLinks);
    const res = await call("POST", "/captacao/agendas", { origin: "https://evil.example", body: validAgenda });
    expect(res.status).toBe(403);
    expect((await res.json()).message).toBe("Origem não permitida");
    expect(prismaMock.captacaoAgenda.create).not.toHaveBeenCalled();
  });
});
