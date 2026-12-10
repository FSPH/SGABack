/**
 * Fumaça cross-tenant FINAL (fatia 6) contra Postgres REAL: duas empresas percorrendo rotas admin + públicas, o WebSocket real
 * (handshake autenticado pela porta AuthProvider e anônimo por painel/slug), o estático /videos/* e a ausência de DEFAULT de tenant.
 * Os módulos têm suítes de isolamento próprias (chamada.tenant.pg / captacao.tenant.pg / identidade.pg): aqui só o que cruza camadas.
 *
 * Só roda com E2E_TEST_DATABASE_URL (ou CHAMADA_/CAPTACAO_/IDENTIDADE_TEST_DATABASE_URL) apontando para um banco migrado e DESCARTÁVEL;
 * sem a variável é ignorado. Cria empresas com slugs únicos e remove os arquivos de vídeo que gravou.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";
import type { AddressInfo } from "net";
import type { Server } from "http";
import WebSocket from "ws";

const PG_URL =
  process.env.E2E_TEST_DATABASE_URL ?? process.env.CHAMADA_TEST_DATABASE_URL ?? process.env.CAPTACAO_TEST_DATABASE_URL ?? process.env.IDENTIDADE_TEST_DATABASE_URL;
const run = Math.random().toString(36).slice(2, 8);

vi.mock("./platform/auth/authMiddleware.ts", async () => ({
  default: (await import("./test/fakeAuthTenant.ts")).fakeAuthWithTenant,
}));
vi.mock("./modules/captacao/infra/emailWorker.ts", () => ({ notifyEmailQueued: vi.fn() }));

describe.skipIf(!PG_URL)("E2E multi-tenant: duas empresas (Postgres real)", () => {
  let app: import("hono").Hono;
  let server: Server;
  let port: number;
  let prisma: import("@prisma/client").PrismaClient;
  const E = {} as Record<"A" | "B", number>;
  const slug = {} as Record<"A" | "B", string>;
  const panel = {} as Record<"A" | "B", number>;
  const written: string[] = [];
  const sockets: WebSocket[] = [];

  const req = async (as: "A" | "B" | null, method: string, p: string, body?: unknown) => {
    const headers: Record<string, string> = { "content-type": "application/json", "x-user": JSON.stringify({ id: 11 }) };
    if (as) headers["x-empresa"] = String(E[as]);
    const res = await app.request(p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* corpo não JSON */ }
    return { status: res.status, json, text };
  };

  /** Conecta ao WS real e espera o "connected". */
  const connect = (query: string, headers: Record<string, string> = {}) =>
    new Promise<{ ws: WebSocket; types: string[] }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`, { headers });
      sockets.push(ws);
      const types: string[] = [];
      ws.on("message", (raw) => {
        const m = JSON.parse(raw.toString());
        types.push(m.type);
        if (m.type === "connected") resolve({ ws, types });
      });
      ws.on("unexpected-response", (_r, res) => reject(Object.assign(new Error("recusado"), { status: res.statusCode })));
      ws.on("error", () => {});
    });
  const settle = () => new Promise((r) => setTimeout(r, 150));

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL;
    process.env.NODE_ENV = "test";
    process.env.CAPTACAO_PEPPER = "pepper-de-teste-com-mais-de-trinta-e-dois-caracteres";
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { Hono } = await import("hono");
    const { serve } = await import("@hono/node-server");
    const { serveStatic } = await import("@hono/node-server/serve-static");
    const { dbUnscoped } = await import("./platform/db/prisma.ts");
    const { errorHandler } = await import("./platform/http/errorHandler.ts");
    const { clearAuthProviders, registerAuthProvider } = await import("./platform/auth/authPort.ts");
    const { createWebSocketServer } = await import("./modules/chamada/infra/realtime/websocket.ts");
    const { resolveEmpresaFromWsQuery } = await import("./modules/chamada/http/middleware/publicTenant.ts");
    const { videosAccess } = await import("./modules/chamada/http/middleware/videosAccess.ts");
    await import("./test/registerChamadaPermissions.ts");
    prisma = dbUnscoped();
    for (const k of ["A", "B"] as const) {
      slug[k] = `e2e${k.toLowerCase()}-${run}`;
      E[k] = (await prisma.empresaOperadora.create({ data: { nome: `E2E ${k}`, slug: slug[k] } })).id;
    }

    app = new Hono();
    app.onError(errorHandler);
    app.use("/videos/*", videosAccess, serveStatic({ root: "./" }));
    app.route("/api/admin", (await import("./modules/chamada/http/routes/admin.ts")).default);
    app.route("/api/display", (await import("./modules/chamada/http/routes/display.ts")).default);
    app.route("/api/admin/captacao", (await import("./modules/captacao/http/routes/captacaoAdmin.ts")).default);
    app.route("/api/public/captacao", (await import("./modules/captacao/http/routes/captacaoPublic.ts")).default);

    // Servidor HTTP real + WS real; autenticação do handshake por um AuthProvider (cookie auth_token=<A|B> => usuário da empresa).
    server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }) as unknown as Server;
    await new Promise((r) => server.once("listening", r));
    port = (server.address() as AddressInfo).port;
    clearAuthProviders();
    registerAuthProvider({
      mode: "barramento",
      hasCredentials: (r) => !!/auth_token=/.exec(r.header("cookie") ?? ""),
      authenticate: async (r) => {
        const who = /auth_token=(A|B)/.exec(r.header("cookie") ?? "")?.[1] as "A" | "B" | undefined;
        if (!who) return { kind: "unauthenticated", message: "x" };
        return { kind: "ok", context: { userId: 11, empresaId: E[who], permissions: new Set(), isSuperAdmin: false, displayName: "u", source: "barramento" } };
      },
    });
    createWebSocketServer(server, { resolveAnonymousEmpresa: resolveEmpresaFromWsQuery });

    for (const who of ["A", "B"] as const) {
      const unit = await req(who, "POST", "/api/admin/units", { name: `Unidade ${who}` });
      expect(unit.status, unit.text).toBe(200);
      const p = await req(who, "POST", "/api/admin/display-panels", { name: `Painel ${who}`, unit_id: unit.json.id });
      expect(p.status, p.text).toBe(200);
      panel[who] = p.json.id;
    }
  });

  afterAll(async () => {
    for (const s of sockets) s.terminate();
    for (const f of written) fs.rmSync(f, { force: true });
    for (const who of ["A", "B"] as const) fs.rmSync(path.join(process.cwd(), "videos", String(E[who])), { recursive: true, force: true });
    server?.close();
    await prisma?.$disconnect();
  });

  it("sem DEFAULT de tenant: INSERT que esquece a empresa falha no banco (nada cai na Padrão)", async () => {
    await expect(prisma.$executeRawUnsafe(`INSERT INTO "units" ("name") VALUES ('sem-tenant-${run}')`)).rejects.toThrow();
    const defaults = await prisma.$queryRawUnsafe<{ n: bigint }[]>(
      `SELECT count(*)::bigint AS n FROM information_schema.columns WHERE column_name = 'empresa_operadora_id' AND column_default IS NOT NULL`,
    );
    expect(Number(defaults[0].n)).toBe(0);
  });

  it("modo barramento: a empresa Padrão é resolvida pelo slug 'padrao'", async () => {
    const { resolvePadraoEmpresaId, clearPadraoEmpresaCache } = await import("./platform/auth/providers/barramentoProvider.ts");
    clearPadraoEmpresaCache();
    const padrao = await prisma.empresaOperadora.findFirst({ where: { slug: "padrao" }, select: { id: true } });
    expect(padrao).not.toBeNull();
    expect(await resolvePadraoEmpresaId()).toBe(padrao!.id);
  });

  it("rotas admin: cada empresa só lista as próprias; sem tenant no contexto => 403 genérico (não 500)", async () => {
    const a = await req("A", "GET", "/api/admin/display-panels");
    const b = await req("B", "GET", "/api/admin/display-panels");
    expect(a.json.map((x: any) => x.id)).toEqual([panel.A]);
    expect(b.json.map((x: any) => x.id)).toEqual([panel.B]);
    const semTenant = await req(null, "GET", "/api/admin/display-panels");
    expect(semTenant.status).toBe(403);
    expect(semTenant.json).toEqual({ success: false, error: "Acesso negado", code: "FORBIDDEN" });
  });

  it("rotas públicas: o painel resolve a empresa; lista por slug traz só a da empresa; slug/painel inexistente => 404", async () => {
    const list = await req(null, "GET", `/api/display/panels?empresa=${slug.A}`);
    expect(list.json.map((x: any) => x.id)).toEqual([panel.A]);
    expect((await req(null, "GET", "/api/display/panels?empresa=nao-existe")).status).toBe(404);
    expect((await req(null, "GET", `/api/display/${panel.B}`)).status).toBe(200);
    expect((await req(null, "GET", "/api/display/999999999")).status).toBe(404);
    const pubCap = await req(null, "GET", `/api/public/captacao/${slug.A}/agendas`);
    expect([200, 404]).toContain(pubCap.status); // rota pública da Captação resolve a empresa pelo slug (cobertura detalhada em captacao.tenant.pg)
  });

  it("WebSocket: evento de A chega a A (anônimo e autenticado) e NÃO a B; handshake sem empresa/inválido é recusado", async () => {
    const anonA = await connect(`?panelId=${panel.A}`);
    const anonASlug = await connect(`?empresa=${slug.A}`);
    const userA = await connect("", { cookie: "auth_token=A" });
    const anonB = await connect(`?panelId=${panel.B}`);
    const userB = await connect("", { cookie: "auth_token=B" });

    await expect(connect("")).rejects.toMatchObject({ status: 400 });
    await expect(connect("?panelId=999999999")).rejects.toMatchObject({ status: 404 });
    await expect(connect(`?panelId=${panel.A}&empresa=${slug.B}`)).rejects.toMatchObject({ status: 422 });

    const r = await req("A", "POST", "/api/admin/units", { name: `Nova A ${run}` }); // dispara units_updated na empresa A
    expect(r.status, r.text).toBe(200);
    await settle();

    for (const c of [anonA, anonASlug, userA]) expect(c.types).toContain("units_updated");
    for (const c of [anonB, userB]) expect(c.types).not.toContain("units_updated");
  });

  it("/videos: só da empresa dona do painel; traversal/outras pastas => 404; admin só lista/apaga os da própria empresa", async () => {
    const root = path.join(process.cwd(), "videos");
    const dirA = path.join(root, String(E.A), `Painel_${panel.A}`);
    fs.mkdirSync(dirA, { recursive: true });
    const file = path.join(dirA, `e2e-${run}.mp4`);
    fs.writeFileSync(file, "video-de-A");
    written.push(file);
    const urlA = `/videos/${E.A}/Painel_${panel.A}/e2e-${run}.mp4`;

    const ok = await app.request(urlA);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("video-de-A");
    // mesma pasta pela "porta" de outra empresa / painel de outra empresa / traversal
    expect((await app.request(`/videos/${E.B}/Painel_${panel.A}/e2e-${run}.mp4`)).status).toBe(404);
    expect((await app.request(`/videos/${E.A}/Painel_${panel.B}/e2e-${run}.mp4`)).status).toBe(404);
    expect((await app.request(`/videos/${E.A}/Painel_${panel.A}/..%2F..%2Fpackage.json`)).status).toBe(404);
    expect((await app.request(`/videos/${E.A}/Painel_${panel.A}/../../package.json`)).status).toBe(404);
    expect((await app.request("/videos/package.json")).status).toBe(404);

    const listB = await req("B", "GET", "/api/admin/display-panels/videos/list");
    expect(JSON.stringify(listB.json)).not.toContain(`e2e-${run}`);
    const listA = await req("A", "GET", "/api/admin/display-panels/videos/list");
    expect(listA.json.map((v: any) => v.url)).toContain(urlA);

    const delB = await req("B", "DELETE", "/api/admin/display-panels/videos/delete", { path: urlA });
    expect(delB.status).toBe(404);
    expect(fs.existsSync(file)).toBe(true);
    const delA = await req("A", "DELETE", "/api/admin/display-panels/videos/delete", { path: urlA });
    expect(delA.status, delA.text).toBe(200);
    expect(fs.existsSync(file)).toBe(false);
  });
});
