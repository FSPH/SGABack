import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPrismaMock } from "../../../../test/prismaMock.ts";
import { tipoAcaoRow } from "../../../../test/captacaoFixtures.ts";

// RBAC dos tipos de ação com a ORDEM DE MONTAGEM REAL (createApp): authMiddleware e o guard por nível reais; só o
// barramento (fetch) e a persistência são simulados. Tipos de ação são SÓ da gestão (nunca do atendimento).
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
  ["GET", "/tipos-acao"],
  ["POST", "/tipos-acao"],
  ["PATCH", "/tipos-acao/1"],
  ["DELETE", "/tipos-acao/1"],
];

const noWrites = () => {
  expect(prismaMock.captacaoTipoAcao.findMany).not.toHaveBeenCalled();
  expect(prismaMock.captacaoTipoAcao.findUnique).not.toHaveBeenCalled();
  expect(prismaMock.captacaoTipoAcao.create).not.toHaveBeenCalled();
  expect(prismaMock.captacaoTipoAcao.update).not.toHaveBeenCalled();
  expect(prismaMock.captacaoTipoAcao.delete).not.toHaveBeenCalled();
};

beforeEach(() => {
  prismaMock = createPrismaMock();
  clearAdminCache();
  process.env.URL_AUTH_BARRAMENTO = "http://barramento.local";
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  prismaMock.captacaoTipoAcao.findMany.mockResolvedValue([tipoAcaoRow()]);
  prismaMock.captacaoTipoAcao.findUnique.mockResolvedValue(tipoAcaoRow());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("/api/admin/captacao/tipos-acao: RBAC", () => {
  it("sem token: 401 em todas as rotas, sem tocar no banco", async () => {
    stubBarramento(gestaoLinks);
    for (const [m, p] of ROUTES) expect((await call(m, p, { token: null })).status, `${m} ${p}`).toBe(401);
    noWrites();
  });

  it("atendimento: 403 em TODAS as rotas de tipo de ação, sem tocar no banco", async () => {
    stubBarramento(atendimentoLinks);
    for (const [m, p] of ROUTES) expect((await call(m, p)).status, `${m} ${p}`).toBe(403);
    noWrites();
  });

  it("usuário sem link da Captação: 403", async () => {
    stubBarramento([{ id_application: 9, path: "/operador" }]);
    for (const [m, p] of ROUTES) expect((await call(m, p)).status, `${m} ${p}`).toBe(403);
    noWrites();
  });

  it("barramento fora do ar: 503 (fail-closed)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => (String(url).includes("/auth/validar") ? json({ user: { id: 7, groups_ids: [3] } }) : json({}, 503))),
    );
    expect((await call("GET", "/tipos-acao")).status).toBe(503);
    expect((await call("DELETE", "/tipos-acao/1")).status).toBe(503);
    noWrites();
  });

  it("gestão (/captacao) e administrador (/admin) alcançam a lista", async () => {
    for (const links of [gestaoLinks, adminLinks]) {
      clearAdminCache();
      stubBarramento(links);
      const res = await call("GET", "/tipos-acao");
      expect(res.status).toBe(200);
      expect((await res.json()).items).toHaveLength(1);
    }
  });

  it("id inválido => 400 já na rota (gestão); a allowlist do atendimento segue sem a rota", async () => {
    stubBarramento(gestaoLinks);
    expect((await call("PATCH", "/tipos-acao/abc")).status).toBe(400);
    expect((await call("DELETE", "/tipos-acao/0")).status).toBe(400);
    clearAdminCache();
    stubBarramento(atendimentoLinks);
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([]);
    prismaMock.captacaoAgendamento.count.mockResolvedValue(0);
    expect((await call("GET", "/agendamentos")).status).toBe(200);
    expect((await call("GET", "/tipos-acao")).status).toBe(403);
  });
});
