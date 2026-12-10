import { describe, it, expect, vi } from "vitest";

const calls: unknown[][] = [];
vi.mock("./infra/realtime/websocket.ts", () => ({ createWebSocketServer: (s: unknown) => calls.push(["ws", s]) }));
vi.mock("./infra/jobs/RoomOccupancySweeper.ts", () => ({ RoomOccupancySweeper: { start: () => calls.push(["sweeper"]) } }));
for (const name of ["admin", "analytics", "dashboard", "display", "live", "operator", "services", "tickets", "workflows"]) {
  vi.doMock(`./http/routes/${name}.ts`, () => ({ default: `${name}-router` }));
}

const chamada = await import("./index.ts");

describe("módulo Chamada (composição)", () => {
  it("expõe os routers da Chamada", () => {
    expect(chamada.routers).toEqual({
      tickets: "tickets-router",
      services: "services-router",
      operator: "operator-router",
      display: "display-router",
      workflows: "workflows-router",
      admin: "admin-router",
      dashboard: "dashboard-router",
      analytics: "analytics-router",
      live: "live-router",
    });
  });

  it("bootChecks não faz nada (contrato uniforme)", () => {
    expect(chamada.bootChecks()).toBeUndefined();
  });

  it("startJobs: WebSocket no servidor HTTP e depois a varredura de salas", () => {
    const server = {} as any;
    chamada.startJobs(server);
    expect(calls).toEqual([["ws", server], ["sweeper"]]);
  });

  it("registra o catálogo de permissões do módulo no registry da platform", async () => {
    const { listPermissions } = await import("../../platform/auth/permissionRegistry.ts");
    const { CHAMADA_PERMISSION_DEFS } = await import("./domain/permissions.ts");
    const mine = listPermissions().filter((p) => p.module === "chamada").map((p) => p.key).sort();
    expect(mine).toEqual(CHAMADA_PERMISSION_DEFS.map((d) => d.key).sort());
  });
});
