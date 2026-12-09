import { describe, it, expect, vi, beforeAll } from "vitest";
import { CHAMADA_PERMISSION as P } from "../../domain/permissions.ts";
import { ALL_CHAMADA_PERMISSIONS } from "../../../../test/fakeAuth.ts";

/** Matriz de RBAC por permissão dos demais routers da Chamada (analytics, dashboard, live, workflows, operator). Banco que falha: guard liberou => 500. */
const failing: any = new Proxy(() => {}, {
  get: (_t, prop) => (prop === "then" ? undefined : failing),
  apply: () => {
    throw new Error("db desligado no teste de RBAC");
  },
});
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => failing, dbUnscoped: () => failing }));
vi.mock("../../infra/realtime/websocket.ts", () => ({ broadcastUpdate: vi.fn(), isOperatorConnected: vi.fn() }));
vi.mock("../../../../platform/auth/authMiddleware.ts", async () => ({
  default: (await import("../../../../test/fakeAuth.ts")).fakeAuthMiddleware,
}));

const routers = {
  analytics: (await import("./analytics.ts")).default,
  dashboard: (await import("./dashboard.ts")).default,
  live: (await import("./live.ts")).default,
  workflows: (await import("./workflows.ts")).default,
  operator: (await import("./operator.ts")).default,
};

type Row = { router: keyof typeof routers; method: string; path: string; needs: string; extra?: string[] };
const ROWS: Row[] = [
  { router: "analytics", method: "GET", path: "/kpis", needs: P.ANALYTICS_LER },
  { router: "analytics", method: "GET", path: "/sla", needs: P.ANALYTICS_LER },
  { router: "analytics", method: "GET", path: "/targets", needs: P.ANALYTICS_LER },
  { router: "analytics", method: "GET", path: "/export?report=sla", needs: P.ANALYTICS_EXPORTAR },
  { router: "analytics", method: "PUT", path: "/targets", needs: P.ANALYTICS_METAS_GERIR },
  { router: "dashboard", method: "GET", path: "/summary", needs: P.ANALYTICS_LER },
  { router: "dashboard", method: "GET", path: "/performance", needs: P.ANALYTICS_LER },
  { router: "live", method: "GET", path: "/", needs: P.CHAMADA_FILA_LER },
  { router: "live", method: "GET", path: "/rooms", needs: P.CHAMADA_FILA_LER },
  { router: "workflows", method: "POST", path: "/", needs: P.CADASTROS_FLUXOS_ESCREVER },
  { router: "workflows", method: "PUT", path: "/1", needs: P.CADASTROS_FLUXOS_ESCREVER },
  { router: "workflows", method: "PATCH", path: "/1/steps/2", needs: P.CADASTROS_FLUXOS_ESCREVER },
  { router: "workflows", method: "DELETE", path: "/1", needs: P.CADASTROS_FLUXOS_ESCREVER },
  { router: "workflows", method: "POST", path: "/1/toggle", needs: P.CADASTROS_FLUXOS_ESCREVER },
  { router: "operator", method: "GET", path: "/state?room_id=1", needs: P.CHAMADA_OPERAR },
  { router: "operator", method: "POST", path: "/rooms/1/claim", needs: P.CHAMADA_OPERAR },
  { router: "operator", method: "POST", path: "/call-next", needs: P.CHAMADA_OPERAR },
  { router: "operator", method: "POST", path: "/tickets/1/finish", needs: P.CHAMADA_OPERAR },
];

const call = (r: Row, perms: readonly string[]) =>
  routers[r.router].request(r.path, {
    method: r.method,
    headers: { "content-type": "application/json", "x-user": JSON.stringify({ id: 9 }), "x-perms": perms.join(",") },
    body: ["GET", "HEAD", "DELETE"].includes(r.method) ? undefined : "{}",
  });

beforeAll(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("RBAC por permissão: analytics, dashboard, live, workflows, operator", () => {
  it.each(ROWS)("$router $method $path exige $needs", async (row) => {
    expect([401, 403]).not.toContain((await call(row, [row.needs])).status);
    expect((await call(row, ALL_CHAMADA_PERMISSIONS.filter((k) => k !== row.needs))).status).toBe(403);
    expect((await call(row, [])).status).toBe(403);
  });

  it("workflows GET /: leitura de referência (fluxos.ler OU app.acessar + admin.referencias.ler)", async () => {
    const get = (perms: string[]) => routers.workflows.request("/", { headers: { "x-user": JSON.stringify({ id: 9 }), "x-perms": perms.join(",") } });
    expect([401, 403]).not.toContain((await get([P.CADASTROS_FLUXOS_LER])).status);
    expect([401, 403]).not.toContain((await get([P.APP_ACESSAR, P.ADMIN_REFERENCIAS_LER])).status);
    expect((await get([P.APP_ACESSAR])).status).toBe(403);
    expect((await get([])).status).toBe(403);
  });
});
