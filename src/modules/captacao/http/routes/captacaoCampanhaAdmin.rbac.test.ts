import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPrismaMock } from "../../../../test/prismaMock.ts";
import { campanhaRow } from "../../../../test/captacaoFixtures.ts";

// RBAC das campanhas com a ORDEM DE MONTAGEM REAL (createApp): authMiddleware e o guard por nível reais; só o
// barramento (fetch) e a persistência são simulados. Campanhas são SÓ da gestão (nunca do atendimento).
let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));
vi.mock("../../../chamada/infra/realtime/websocket.ts", () => ({ broadcastUpdate: vi.fn(), isOperatorConnected: vi.fn() }));

const { createApp } = await import("../../../../app.ts");
const { clearAdminCache } = await import("../../../../platform/auth/providers/barramentoPermissions.ts");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const TOKEN = `h.${Buffer.from(JSON.stringify({ groups_ids: [3] })).toString("base64url")}.s`;

function stubBarramento(links: unknown[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).includes("/auth/validar")) return json({ user: { id: 7, groups_ids: [3] } });
      if (String(url).includes("/permissionsLinksGroups/byGroup/")) return json(links);
      return json({});
    }),
  );
}

const gestaoLinks = [{ id_application: 9, path: "/captacao" }];
const adminLinks = [{ id_application: 9, path: "/admin" }];
const atendimentoLinks = [{ id_application: 9, path: "/captacao/atendimento" }];

const call = (method: string, path: string, opts: { token?: string | null; body?: unknown } = {}) => {
  const token = opts.token === undefined ? TOKEN : opts.token;
  return createApp().request(`/api/admin/captacao${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: ["GET", "HEAD"].includes(method) ? undefined : JSON.stringify(opts.body ?? {}),
  });
};

const ROUTES: Array<[string, string]> = [
  ["GET", "/campanhas"],
  ["POST", "/campanhas"],
  ["GET", "/campanhas/1"],
  ["PUT", "/campanhas/1"],
  ["DELETE", "/campanhas/1"],
  ["PATCH", "/campanhas/1/status"],
  ["POST", "/campanhas/1/agenda"],
  ["PUT", "/campanhas/1/agendas/5"],
  ["DELETE", "/campanhas/1/agendas/5"],
  ["GET", "/campanhas/1/convite"],
  ["POST", "/campanhas/1/convite/novo"],
  ["POST", "/campanhas/1/convite/enviar-email"],
];

const noCampaignWrites = () => {
  expect(prismaMock.captacaoCampanha.findMany).not.toHaveBeenCalled();
  expect(prismaMock.captacaoCampanha.findUnique).not.toHaveBeenCalled();
  expect(prismaMock.captacaoCampanha.create).not.toHaveBeenCalled();
  expect(prismaMock.captacaoCampanha.update).not.toHaveBeenCalled();
  expect(prismaMock.captacaoCampanha.delete).not.toHaveBeenCalled();
  expect(prismaMock.captacaoAgenda.create).not.toHaveBeenCalled();
};

beforeEach(() => {
  prismaMock = createPrismaMock();
  clearAdminCache();
  process.env.URL_AUTH_BARRAMENTO = "http://barramento.local";
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  prismaMock.captacaoCampanha.findMany.mockResolvedValue([]);
  prismaMock.captacaoCampanha.count.mockResolvedValue(0);
  prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow());
  prismaMock.captacaoAgenda.findMany.mockResolvedValue([]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("/api/admin/captacao/campanhas: RBAC", () => {
  it("sem token: 401 em todas as rotas, sem tocar no banco", async () => {
    stubBarramento(gestaoLinks);
    for (const [m, p] of ROUTES) expect((await call(m, p, { token: null })).status, `${m} ${p}`).toBe(401);
    noCampaignWrites();
  });

  it("atendimento: 403 em TODAS as rotas de campanha, sem tocar no banco", async () => {
    stubBarramento(atendimentoLinks);
    for (const [m, p] of ROUTES) expect((await call(m, p)).status, `${m} ${p}`).toBe(403);
    noCampaignWrites();
  });

  it("customGoals (metas/situações) só pela gestão: atendimento recebe 403 e nenhuma meta é lida ou gravada", async () => {
    stubBarramento(atendimentoLinks);
    const body = { customGoals: { metas: [], situacoes: [{ nome: "Gestante" }] } };
    expect((await call("PUT", "/campanhas/1", { body })).status).toBe(403);
    expect((await call("POST", "/campanhas", { body: { ...body, name: "X" } })).status).toBe(403);
    for (const model of ["captacaoCampanhaMeta", "captacaoCampanhaMetaOpcao", "captacaoCampanhaSituacao", "captacaoAgendamentoMeta"]) {
      for (const fn of Object.values(prismaMock[model]) as any[]) expect(fn).not.toHaveBeenCalled();
    }
    noCampaignWrites();
  });

  it("usuário sem link da Captação: 403", async () => {
    stubBarramento([{ id_application: 9, path: "/operador" }]);
    for (const [m, p] of ROUTES) expect((await call(m, p)).status, `${m} ${p}`).toBe(403);
    noCampaignWrites();
  });

  it("barramento fora do ar: 503 (fail-closed)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => (String(url).includes("/auth/validar") ? json({ user: { id: 7, groups_ids: [3] } }) : json({}, 503))),
    );
    expect((await call("GET", "/campanhas")).status).toBe(503);
    expect((await call("DELETE", "/campanhas/1")).status).toBe(503);
    noCampaignWrites();
  });

  it("gestão (/captacao) e administrador (/admin) alcançam as campanhas", async () => {
    for (const links of [gestaoLinks, adminLinks]) {
      clearAdminCache();
      stubBarramento(links);
      const list = await call("GET", "/campanhas");
      expect(list.status).toBe(200);
      expect(await list.json()).toEqual({ items: [], total: 0, page: 1, limit: 20 });
      expect((await call("GET", "/campanhas/1")).status).toBe(200);
    }
  });

  it("id inválido => 400 já na rota (gestão)", async () => {
    stubBarramento(gestaoLinks);
    expect((await call("GET", "/campanhas/abc")).status).toBe(400);
    expect((await call("PATCH", "/campanhas/0/status")).status).toBe(400);
  });

  it("a allowlist do atendimento NÃO ganhou rota de campanha (regressão): check-in segue passando", async () => {
    stubBarramento(atendimentoLinks);
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([]);
    prismaMock.captacaoAgendamento.count.mockResolvedValue(0);
    expect((await call("GET", "/agendamentos")).status).toBe(200);
    expect((await call("GET", "/campanhas")).status).toBe(403);
  });
});
