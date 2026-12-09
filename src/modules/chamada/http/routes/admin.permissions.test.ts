import { describe, it, expect, vi, beforeAll } from "vitest";
import { CHAMADA_PERMISSION as P } from "../../domain/permissions.ts";
import { ALL_CHAMADA_PERMISSIONS } from "../../../../test/fakeAuth.ts";

/**
 * Matriz de RBAC por PERMISSÃO de /api/admin: cada rota exige a chave do catálogo certa (e nada mais). O banco é um proxy que falha:
 * se o guard deixar passar, o handler cai em 500 (nunca 401/403); se negar, 403 sem chegar ao handler.
 */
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

const admin = (await import("./admin.ts")).default;

/** "MÉTODO /caminho" -> chave exigida; `ref:` = leitura de referência (a chave do cadastro OU app.acessar + admin.referencias.ler). */
const MATRIX: Record<string, string> = {
  "GET /settings": P.SISTEMA_CONFIGURACOES_LER,
  "PUT /settings": P.SISTEMA_CONFIGURACOES_ESCREVER,
  "GET /units": `ref:${P.CADASTROS_UNIDADES_LER}`,
  "POST /units": P.CADASTROS_UNIDADES_ESCREVER,
  "PUT /units/:id": P.CADASTROS_UNIDADES_ESCREVER,
  "DELETE /units/:id": P.CADASTROS_UNIDADES_ESCREVER,
  "POST /units/:id/toggle": P.CADASTROS_UNIDADES_ESCREVER,
  "GET /services": `ref:${P.CADASTROS_SERVICOS_LER}`,
  "POST /services": P.CADASTROS_SERVICOS_ESCREVER,
  "PUT /services/:id": P.CADASTROS_SERVICOS_ESCREVER,
  "POST /services/:id/toggle": P.CADASTROS_SERVICOS_ESCREVER,
  "GET /services/:id/rooms": P.CADASTROS_SERVICOS_LER,
  "POST /services/:id/rooms": P.CADASTROS_SERVICOS_ESCREVER,
  "GET /workflows/:id/diagram": P.CADASTROS_FLUXOS_LER,
  "GET /services/:id/cancel-reasons": P.CADASTROS_SERVICOS_LER,
  "PUT /services/:id/cancel-reasons": P.CADASTROS_SERVICOS_ESCREVER,
  "DELETE /services/:id": P.CADASTROS_SERVICOS_ESCREVER,
  "GET /rooms": `ref:${P.CADASTROS_SALAS_LER}`,
  "POST /rooms": P.CADASTROS_SALAS_ESCREVER,
  "PUT /rooms/:id": P.CADASTROS_SALAS_ESCREVER,
  "POST /rooms/:id/toggle": P.CADASTROS_SALAS_ESCREVER,
  "DELETE /rooms/:id": P.CADASTROS_SALAS_ESCREVER,
  "POST /rooms/:id/release-occupant": P.CADASTROS_SALAS_LIBERAR,
  "GET /rooms/:id/services": P.CADASTROS_SALAS_LER,
  "POST /rooms/:id/services": P.CADASTROS_SALAS_ESCREVER,
  "GET /rooms/:id/cancel-reasons": P.CADASTROS_SALAS_LER,
  "POST /rooms/:id/cancel-reasons": P.CADASTROS_SALAS_ESCREVER,
  "PUT /rooms/cancel-reasons/:id": P.CADASTROS_SALAS_ESCREVER,
  "DELETE /rooms/cancel-reasons/:id": P.CADASTROS_SALAS_ESCREVER,
  "GET /totems": `ref:${P.DISPOSITIVOS_TOTENS_LER}`,
  "GET /totems/:id": `ref:${P.DISPOSITIVOS_TOTENS_LER}`,
  "POST /totems/:id/services": P.DISPOSITIVOS_TOTENS_ESCREVER,
  "POST /totems": P.DISPOSITIVOS_TOTENS_ESCREVER,
  "PUT /totems/:id": P.DISPOSITIVOS_TOTENS_ESCREVER,
  "POST /totems/:id/toggle": P.DISPOSITIVOS_TOTENS_ESCREVER,
  "DELETE /totems/:id": P.DISPOSITIVOS_TOTENS_ESCREVER,
  "GET /tickets": P.ACOMPANHAMENTO_HISTORICO_LER,
  "GET /tickets/:id/timeline": P.ACOMPANHAMENTO_HISTORICO_LER,
  "GET /tickets/active": P.ACOMPANHAMENTO_FLUXO_LER,
  "POST /tickets/:id/move": P.ACOMPANHAMENTO_FLUXO_MOVER,
  "GET /priority-types": `ref:${P.CADASTROS_PRIORIDADES_LER}`,
  "POST /priority-types": P.CADASTROS_PRIORIDADES_ESCREVER,
  "PUT /priority-types/:id": P.CADASTROS_PRIORIDADES_ESCREVER,
  "DELETE /priority-types/:id": P.CADASTROS_PRIORIDADES_ESCREVER,
  "POST /priority-types/:id/toggle": P.CADASTROS_PRIORIDADES_ESCREVER,
  "GET /display-panels": `ref:${P.DISPOSITIVOS_PAINEIS_LER}`,
  "POST /display-panels": P.DISPOSITIVOS_PAINEIS_ESCREVER,
  "PUT /display-panels/:id": P.DISPOSITIVOS_PAINEIS_ESCREVER,
  "POST /display-panels/:id/toggle": P.DISPOSITIVOS_PAINEIS_ESCREVER,
  "DELETE /display-panels/:id": P.DISPOSITIVOS_PAINEIS_ESCREVER,
  "GET /display-panels/videos/list": P.DISPOSITIVOS_PAINEIS_LER,
  "DELETE /display-panels/videos/delete": P.DISPOSITIVOS_PAINEIS_ESCREVER,
  "POST /display-panels/:id/upload-video": P.DISPOSITIVOS_PAINEIS_ESCREVER,
};

const entries = Object.entries(MATRIX).map(([route, req]) => {
  const [method, path] = route.split(" ");
  const isRef = req.startsWith("ref:");
  return { route, method, path, key: isRef ? req.slice(4) : req, isRef };
});

const call = (method: string, path: string, perms: readonly string[]) =>
  admin.request(path.replace(/:\w+/g, "1"), {
    method,
    headers: { "content-type": "application/json", "x-user": JSON.stringify({ id: 9 }), "x-perms": perms.join(",") },
    body: ["GET", "HEAD", "DELETE"].includes(method) ? undefined : "{}",
  });

beforeAll(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("/api/admin: a matriz cobre exatamente as rotas registradas", () => {
  it("toda rota do router está na matriz e vice-versa (nova rota sem permissão falha aqui)", () => {
    const registered = admin.routes
      .filter((r) => r.method !== "ALL")
      .map((r) => `${r.method} ${r.path}`);
    expect([...new Set(registered)].sort()).toEqual(Object.keys(MATRIX).sort());
  });
});

describe("/api/admin: permissão por rota (fail-closed)", () => {
  it.each(entries)("$route: só a chave exigida (+ app.acessar) passa; sem ela 403", async ({ method, path, key, isRef }) => {
    const allowed = await call(method, path, [P.APP_ACESSAR, key]);
    expect([401, 403], `${method} ${path} com a chave`).not.toContain(allowed.status);

    const without = ALL_CHAMADA_PERMISSIONS.filter((k) => k !== key && !(isRef && k === P.ADMIN_REFERENCIAS_LER));
    const denied = await call(method, path, without);
    expect(denied.status, `${method} ${path} sem a chave`).toBe(403);
  });

  it.each(entries.filter((e) => e.isRef))("$route (referência): app.acessar + admin.referencias.ler também passam", async ({ method, path }) => {
    const res = await call(method, path, [P.APP_ACESSAR, P.ADMIN_REFERENCIAS_LER]);
    expect([401, 403]).not.toContain(res.status);
  });

  it.each(entries)("$route: sem app.acessar (mesmo com a chave) 403", async ({ method, path, key }) => {
    expect((await call(method, path, [key])).status).toBe(403);
  });

  it("sem nenhuma permissão: 403 (o 401 sem contexto de auth é coberto em requirePermission.test.ts)", async () => {
    expect((await call("GET", "/units", [])).status).toBe(403);
  });
});
