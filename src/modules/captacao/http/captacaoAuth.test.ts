import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import requireAdmin, { clearAdminCache } from "../../../platform/auth/requireAdmin.ts";
import {
  requireCaptacao,
  CAPTACAO_ROUTES,
  CAPTACAO_ATENDIMENTO_ROUTES,
  requireCaptacaoAtendimento,
  requireCaptacaoByLevel,
  hasCaptacaoAtendimentoAccess,
} from "./captacaoAuth.ts";

const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (payload: unknown) => `h.${b64url(payload)}.s`;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function buildApp(user: any = { id: 5 }, token: string | undefined = jwt({ groups_ids: [3] })) {
  const app = new Hono<any>();
  app.use(async (c, next) => {
    c.set("user", user);
    if (token) c.set("authToken", token);
    await next();
  });
  app.use(requireAdmin);
  app.get("/x", (c) => c.json({ ok: true }));
  return app;
}

beforeEach(() => {
  process.env.URL_AUTH_BARRAMENTO = "http://barramento.local/";
  clearAdminCache();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("requireCaptacao (guard do módulo Captação)", () => {
  function appCap(user: any = { id: 5 }) {
    const app = new Hono<any>();
    app.use(async (c, next) => {
      c.set("user", user);
      c.set("authToken", jwt({ groups_ids: [3] }));
      await next();
    });
    app.use(requireCaptacao);
    app.get("/x", (c) => c.json({ ok: true }));
    return app;
  }
  const withPath = (path: unknown, id_application: unknown = 9) => [{ id_application, path }];
  const stubLinks = (links: unknown) => vi.stubGlobal("fetch", vi.fn(async () => json(links)));

  it("allowlist fixa: /captacao, alias /capitacao e rotas de admin", () => {
    expect([...CAPTACAO_ROUTES]).toEqual(["/captacao", "/capitacao", "/admin", "/administrador"]);
  });

  it.each(["/captacao", "/capitacao", "/admin", "/administrador"])("200 com o link %s da aplicação 9", async (path) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(withPath(path))));
    expect((await appCap().request("/x")).status).toBe(200);
  });

  it.each(["/captacaoX", "/captacao/", "/captacao/agendas", "/xcaptacao", "captacao", "/captacao?x=1", "/capta", ""])(
    "403 para o link %j (igualdade exata, não prefixo)",
    async (path) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(withPath(path))));
      const res = await appCap().request("/x");
      expect(res.status).toBe(403);
      expect((await res.json()).error).toBe("Acesso restrito à Captação");
    },
  );

  it("caracterização: trim + lowercase => /CAPTACAO e '/captacao ' PASSAM", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(withPath("/CAPTACAO"))));
    expect((await appCap().request("/x")).status).toBe(200);
    clearAdminCache();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(withPath("/captacao "))));
    expect((await appCap().request("/x")).status).toBe(200);
  });

  it.each([1, 2, 90, "19", "abc", null, "", 0])("403 com /captacao em id_application=%j (só a aplicação 9 vale)", async (app) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(withPath("/captacao", app))));
    expect((await appCap().request("/x")).status).toBe(403);
  });

  it("/captacao de outra aplicação não vale mesmo havendo outro link da 9", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(json([{ id_application: 2, path: "/captacao" }, { id_application: 9, path: "/operador" }])),
    );
    expect((await appCap().request("/x")).status).toBe(403);
  });

  it("requireAdmin NÃO aceita /captacao (o guard novo não alarga os demais)", async () => {
    stubLinks(withPath("/captacao"));
    expect((await buildApp().request("/x")).status).toBe(403);
    clearAdminCache();
    expect((await appCap().request("/x")).status).toBe(200);
  });

  it("revogação DENTRO do TTL continua liberada (cache, janela de 60s); FORA do TTL bloqueia", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(withPath("/captacao")))
      .mockResolvedValue(json([])); // permissão revogada no barramento
    vi.stubGlobal("fetch", fetchMock);
    const app = appCap();

    expect((await app.request("/x")).status).toBe(200);
    vi.advanceTimersByTime(59_000);
    expect((await app.request("/x")).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2_000);
    expect((await app.request("/x")).status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it("clearAdminCache aplica a revogação imediatamente", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(json(withPath("/captacao"))).mockResolvedValue(json([]));
    vi.stubGlobal("fetch", fetchMock);
    const app = appCap();
    expect((await app.request("/x")).status).toBe(200);
    clearAdminCache();
    expect((await app.request("/x")).status).toBe(403);
  });

  it("401 sem token; 503 com barramento fora (não cacheia); 403 sem grupos", async () => {
    const noToken = new Hono<any>();
    noToken.use(async (c, next) => {
      c.set("user", { id: 1 });
      await next();
    });
    noToken.use(requireCaptacao);
    noToken.get("/x", (c) => c.json({ ok: true }));
    expect((await noToken.request("/x")).status).toBe(401);

    vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValue(json(withPath("/captacao"))));
    const app = appCap();
    expect((await app.request("/x")).status).toBe(503);
    expect((await app.request("/x")).status).toBe(200);

    clearAdminCache();
    const semGrupos = new Hono<any>();
    semGrupos.use(async (c, next) => {
      c.set("user", { id: 9 });
      c.set("authToken", "nao-jwt");
      await next();
    });
    semGrupos.use(requireCaptacao);
    semGrupos.get("/x", (c) => c.json({ ok: true }));
    expect((await semGrupos.request("/x")).status).toBe(403);
  });

  it("o log de acesso negado não registra o token", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json([])));
    await appCap().request("/x");
    const logged = JSON.stringify((console.warn as any).mock.calls);
    expect(logged).toContain("requireCaptacao");
    expect(logged).not.toContain("h.");
  });
});

describe("requireCaptacaoAtendimento / requireCaptacaoByLevel (dois níveis)", () => {
  function appLevel(mw: any) {
    const app = new Hono<any>();
    app.use(async (c, next) => {
      c.set("user", { id: 5 });
      c.set("authToken", jwt({ groups_ids: [3] }));
      await next();
    });
    app.use(mw);
    app.all("/*", (c) => c.json({ level: c.get("captacaoLevel") ?? null }));
    return app;
  }
  const stub = (path: string) => vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json([{ id_application: 9, path }])));

  it("allowlist fixa do atendimento", () => {
    expect([...CAPTACAO_ATENDIMENTO_ROUTES]).toEqual(["/captacao/atendimento", "/capitacao/atendimento"]);
  });

  it.each(["/captacao/atendimento", "/capitacao/atendimento"])("%s => nível atendimento no contexto", async (path) => {
    stub(path);
    const res = await appLevel(requireCaptacaoAtendimento).request("/x");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ level: "atendimento" });
  });

  it.each(["/captacao", "/capitacao", "/admin", "/administrador"])("%s => nível gestão (o mais alto) também no guard de atendimento", async (path) => {
    stub(path);
    expect(await (await appLevel(requireCaptacaoAtendimento).request("/x")).json()).toEqual({ level: "gestao" });
  });

  it("requireCaptacao (gestão) grava gestao e NEGA o link de atendimento", async () => {
    stub("/captacao");
    expect(await (await appLevel(requireCaptacao).request("/x")).json()).toEqual({ level: "gestao" });
    clearAdminCache();
    stub("/captacao/atendimento");
    expect((await appLevel(requireCaptacao).request("/x")).status).toBe(403);
  });

  it("sem nenhum link: 403; barramento 5xx: 503", async () => {
    stub("/operador");
    expect((await appLevel(requireCaptacaoAtendimento).request("/x")).status).toBe(403);
    clearAdminCache();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({}, 503)));
    expect((await appLevel(requireCaptacaoAtendimento).request("/x")).status).toBe(503);
  });

  it("requireCaptacaoByLevel: só método+path da allowlist aceitam atendimento; o resto exige gestão", async () => {
    const mw = requireCaptacaoByLevel([{ method: "GET", path: /^\/ok$/ }]);
    stub("/captacao/atendimento");
    const app = appLevel(mw);
    expect((await app.request("/ok")).status).toBe(200);
    expect((await app.request("/ok", { method: "POST" })).status).toBe(403);
    expect((await app.request("/outra")).status).toBe(403);
  });
});

describe("hasCaptacaoAtendimentoAccess: igualdade exata do link", () => {
  const tok = jwt({ groups_ids: [3] });
  it.each(["/captacao/atendimento/", "/CAPTACAO/ATENDIMENTO", "/captacao/atendimentoX", "/captacao/atendimento/x", "captacao/atendimento"])(
    "link %j",
    async (path) => {
      clearAdminCache();
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json([{ id_application: 9, path }])));
      const r = await hasCaptacaoAtendimentoAccess(tok, { id: 5 });
      // Caracterização: normalizeRoute faz trim + lowercase (caixa passa); barra final e sufixo não.
      const expected = path === "/CAPTACAO/ATENDIMENTO";
      expect(r.admin).toBe(expected);
      if (expected) expect(r.level).toBe("atendimento");
    },
  );
});

