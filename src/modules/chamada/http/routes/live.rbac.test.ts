import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";

const get = vi.fn();
vi.mock("../../application/LiveDashboardService.ts", () => ({ LiveDashboardService: { get: (...a: unknown[]) => get(...a) } }));

const live = (await import("./live.ts")).default;
const { clearAdminCache } = await import("../../../../platform/auth/requireAdmin.ts");

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const TOKEN = `h.${Buffer.from(JSON.stringify({ groups_ids: [3] })).toString("base64url")}.s`;

function stub(links: unknown[]) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (String(url).includes("/auth/validar")) return json({ user: { id: 7, groups_ids: [3] } });
    if (String(url).includes("/permissionsLinksGroups/byGroup/")) return json(links);
    return json({});
  }));
}

const call = (path = "", token: string | null = TOKEN) => {
  const app = new Hono();
  app.route("/api/live", live);
  return app.request(`/api/live${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
};

beforeEach(() => { process.env.URL_AUTH_BARRAMENTO = "http://barramento.local"; vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "error").mockImplementation(() => {}); clearAdminCache(); get.mockReset(); get.mockResolvedValue({ ok: true }); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("GET /api/live", () => {
  it("sem token => 401 e não consulta", async () => {
    stub([]);
    expect((await call("", null)).status).toBe(401);
    expect(get).not.toHaveBeenCalled();
  });

  it("sem acesso à aplicação => 403", async () => {
    stub([{ id_application: 99, path: "/operator" }]);
    expect((await call()).status).toBe(403);
    expect(get).not.toHaveBeenCalled();
  });

  it("operador com acesso à aplicação vê o painel (no-store) e unitId é repassado", async () => {
    stub([{ id_application: 9, path: "/operator" }]);
    const res = await call("?unitId=2");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(get).toHaveBeenCalledWith(2);
  });

  it("sem unitId consulta todas as unidades", async () => {
    stub([{ id_application: 9, path: "/operator" }]);
    await call();
    expect(get).toHaveBeenCalledWith(undefined);
  });

  it.each(["abc", "0", "-1", "1.5", "1e3", "2147483648"])("unitId inválido (%s) => 400", async (v) => {
    stub([{ id_application: 9, path: "/operator" }]);
    expect((await call(`?unitId=${v}`)).status).toBe(400);
    expect(get).not.toHaveBeenCalled();
  });
});
