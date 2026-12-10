import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";

// Integração de RBAC: authMiddleware e requireAdmin REAIS; só o barramento (fetch) e a persistência são simulados.
const prismaMock: any = {
  room: { findMany: vi.fn() },
  priorityType: { findMany: vi.fn() },
  displaySettings: { findMany: vi.fn() },
};
const unitModel = { findAll: vi.fn() };
const serviceModel = { findAll: vi.fn() };
const totemModel = { findAll: vi.fn(), findById: vi.fn() };
const roomModel = { formatWithOccupants: vi.fn(), update: vi.fn(), findById: vi.fn(), forceRelease: vi.fn() };

import "../../../../test/registerChamadaPermissions.ts";
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));
vi.mock("../../infra/realtime/websocket.ts", () => ({ broadcastUpdate: vi.fn(), isOperatorConnected: vi.fn() }));
vi.mock("../../infra/Unit.ts", () => ({ UnitModel: unitModel }));
vi.mock("../../infra/Service.ts", () => ({ ServiceModel: serviceModel }));
vi.mock("../../infra/Totem.ts", () => ({ TotemModel: totemModel }));
vi.mock("../../infra/Room.ts", () => ({ RoomModel: roomModel }));
vi.mock("../controllers/SettingsController.ts", () => ({
  SettingsController: { get: (c: any) => c.json({ secret: true }), update: (c: any) => c.json({ ok: true }) },
}));

const admin = (await import("./admin.ts")).default;
const { clearAdminCache } = await import("../../../../platform/auth/providers/barramentoPermissions.ts");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const TOKEN = `h.${Buffer.from(JSON.stringify({ groups_ids: [3] })).toString("base64url")}.s`;

/** Barramento simulado: /auth/validar valida o usuário; byGroup devolve os links do papel. */
function stubBarramento(links: unknown[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).includes("/auth/validar")) return json({ user: { id: 7, groups_ids: [3] } });
      if (String(url).includes("/permissionsLinksGroups/byGroup/")) return json(links);
      return json({}); // auditoria
    })
  );
}

const operatorLinks = [{ id_application: 9, path: "/operator" }];
const adminLinks = [{ id_application: 9, path: "/admin" }];

const call = (method: string, path: string, token: string | null = TOKEN) => {
  const app = new Hono();
  app.route("/api/admin", admin);
  return app.request(`/api/admin${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: ["GET", "HEAD"].includes(method) ? undefined : "{}",
  });
};

beforeEach(() => {
  vi.resetAllMocks();
  clearAdminCache();
  process.env.URL_AUTH_BARRAMENTO = "http://barramento.local";
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  unitModel.findAll.mockResolvedValue([]);
  serviceModel.findAll.mockResolvedValue([]);
  totemModel.findAll.mockResolvedValue([]);
  totemModel.findById.mockResolvedValue({ id: 1, unitId: 1, totemServices: [] });
  prismaMock.room.findMany.mockResolvedValue([]);
  prismaMock.priorityType.findMany.mockResolvedValue([]);
  prismaMock.displaySettings.findMany.mockResolvedValue([]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("/api/admin RBAC (allowlist fail-closed)", () => {
  it("usuário com acesso à app, sem /admin: leituras da allowlist 200", async () => {
    stubBarramento(operatorLinks);
    for (const p of ["/units", "/services", "/rooms", "/totems", "/totems/1", "/priority-types", "/display-panels"]) {
      expect((await call("GET", p)).status, p).toBe(200);
    }
  });

  it("usuário sem /admin: leituras sensíveis, mutações e rotas parecidas 403 com {error,message}", async () => {
    stubBarramento(operatorLinks);
    const denied: [string, string][] = [
      ["GET", "/settings"],
      ["PUT", "/settings"],
      ["GET", "/tickets"],
      ["GET", "/tickets/active?unitId=1"],
      ["POST", "/tickets/1/move"],
      ["GET", "/display-panels/videos/list"],
      ["GET", "/rooms/1/cancel-reasons"],
      ["GET", "/rooms/1/services"],
      ["GET", "/services/1/rooms"],
      ["POST", "/units"],
      ["PUT", "/rooms/1"],
      ["DELETE", "/rooms/1"],
      ["POST", "/rooms/1/release-occupant"],
      ["POST", "/rooms"],
      ["POST", "/display-panels/1/upload-video"],
    ];
    for (const [m, p] of denied) {
      const res = await call(m, p);
      expect(res.status, `${m} ${p}`).toBe(403);
      const body = await res.json();
      expect(body.error).toBe("Sem permissão para esta operação");
      expect(body.message).toBe(body.error);
    }
  });

  it("rota inexistente parecida com uma protegida: 404 sem expor dado (não há mais allowlist por regex)", async () => {
    stubBarramento(operatorLinks);
    expect((await call("GET", "/rooms/cancel-reasons/1")).status).toBe(404);
    expect((await call("GET", "/totems/1/extra")).status).toBe(404);
    expect((await call("GET", "/units/1")).status).toBe(404);
  });

  it("mutação em path da allowlist (POST /units, /rooms) continua exigindo admin", async () => {
    stubBarramento(operatorLinks);
    expect((await call("POST", "/rooms")).status).toBe(403);
    expect((await call("DELETE", "/totems/1")).status).toBe(403);
    expect((await call("POST", "/totems/1/toggle")).status).toBe(403);
    expect((await call("GET", "/workflows/1/diagram")).status).toBe(403);
  });

  it("usuário sem nenhum link da aplicação: 403 até na allowlist", async () => {
    stubBarramento([{ id_application: 1, path: "/outra" }]);
    const res = await call("GET", "/units");
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("Sem permissão para esta operação");
  });

  it("administrador: leitura sensível e allowlist 200", async () => {
    stubBarramento(adminLinks);
    for (const p of ["/units", "/services", "/rooms", "/settings", "/tickets"]) {
      expect((await call("GET", p)).status, p).not.toBe(403);
    }
    expect((await call("GET", "/settings")).status).toBe(200);
    expect((await call("PUT", "/settings")).status).toBe(200);
  });

  it("sem token: 401", async () => {
    stubBarramento(adminLinks);
    expect((await call("GET", "/units", null)).status).toBe(401);
    expect((await call("PUT", "/settings", null)).status).toBe(401);
  });
});
