import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";

const get = vi.fn();
const report = vi.fn();
import "../../../../test/registerChamadaPermissions.ts";
vi.mock("../../application/RoomReportService.ts", () => ({ RoomReportService: { get: (...a: unknown[]) => report(...a) } }));
vi.mock("../../application/LiveDashboardService.ts", () => ({ LiveDashboardService: { get: (...a: unknown[]) => get(...a) } }));

const live = (await import("./live.ts")).default;
const { clearAdminCache } = await import("../../../../platform/auth/providers/barramentoPermissions.ts");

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
    expect(get).toHaveBeenCalledWith(2, undefined);
  });

  it("serviceId é repassado junto com a unidade; sozinho filtra todas as unidades", async () => {
    stub([{ id_application: 9, path: "/operator" }]);
    await call("?unitId=2&serviceId=10");
    expect(get).toHaveBeenLastCalledWith(2, 10);
    await call("?serviceId=10");
    expect(get).toHaveBeenLastCalledWith(undefined, 10);
  });

  it("sem unitId consulta todas as unidades", async () => {
    stub([{ id_application: 9, path: "/operator" }]);
    await call();
    expect(get).toHaveBeenCalledWith(undefined, undefined);
  });

  it.each(["abc", "0", "-1", "1.5", "1e3", "2147483648"])("unitId inválido (%s) => 400", async (v) => {
    stub([{ id_application: 9, path: "/operator" }]);
    expect((await call(`?unitId=${v}`)).status).toBe(400);
    expect((await call(`?serviceId=${v}`)).status).toBe(400);
    expect(get).not.toHaveBeenCalled();
  });
});

describe("GET /api/live/rooms", () => {
  beforeEach(() => { report.mockReset(); report.mockResolvedValue({ ok: true, body: { rows: [] } }); });

  it("sem token => 401 e sem acesso => 403, sem consultar", async () => {
    stub([]);
    expect((await call("/rooms", null)).status).toBe(401);
    stub([{ id_application: 99, path: "/operator" }]);
    expect((await call("/rooms")).status).toBe(403);
    expect(report).not.toHaveBeenCalled();
  });

  it("repassa período, intervalo e unitId; no-store", async () => {
    stub([{ id_application: 9, path: "/operator" }]);
    const res = await call("/rooms?period=custom&from=2026-11-01&to=2026-11-03&unitId=2");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(report).toHaveBeenCalledWith("custom", 2, "2026-11-01", "2026-11-03", expect.any(Date), undefined);
    await call("/rooms?period=week&unitId=2&serviceId=10");
    expect(report).toHaveBeenLastCalledWith("week", 2, undefined, undefined, expect.any(Date), 10);
  });

  it("padrão é hoje; period e unitId inválidos => 400; erro de intervalo do serviço => 400", async () => {
    stub([{ id_application: 9, path: "/operator" }]);
    await call("/rooms");
    expect(report).toHaveBeenCalledWith("today", undefined, undefined, undefined, expect.any(Date), undefined);
    expect((await call("/rooms?period=ano")).status).toBe(400);
    expect((await call("/rooms?unitId=abc")).status).toBe(400);
    expect((await call("/rooms?serviceId=abc")).status).toBe(400);
    report.mockResolvedValue({ ok: false, field: "to", message: "Período inválido" });
    expect((await call("/rooms?period=custom&from=2026-11-05&to=2026-11-01")).status).toBe(400);
  });
});
