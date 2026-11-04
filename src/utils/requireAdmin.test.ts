import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import requireAdmin, {
  isAdminUser,
  extractGroupIds,
  decodeJwtPayload,
  clearAdminCache,
  BarramentoUnavailableError,
  hasAppAccess,
  requireAppAccess,
  requireCaptacao,
  CAPTACAO_ROUTES,
  CAPTACAO_ATENDIMENTO_ROUTES,
  requireCaptacaoAtendimento,
  requireCaptacaoByLevel,
  hasCaptacaoAtendimentoAccess,
} from "./requireAdmin.ts";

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

const adminLinks = [{ id_application: 9, path: " /Admin " }];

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

describe("requireAdmin (middleware)", () => {
  it("200 para administrador (link /admin da aplicação 9) e envia o cookie ao barramento", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(adminLinks));
    vi.stubGlobal("fetch", fetchMock);

    const res = await buildApp().request("/x");

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://barramento.local/permissionsLinksGroups/byGroup/3",
      expect.objectContaining({ headers: { Cookie: expect.stringContaining("auth_token=h.") } })
    );
  });

  it("repassa o User-Agent do navegador ao barramento (ele amarra o token ao UA e bloqueia 'node')", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(adminLinks));
    vi.stubGlobal("fetch", fetchMock);

    const res = await buildApp().request("/x", { headers: { "user-agent": "Mozilla/5.0 Teste" } });

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://barramento.local/permissionsLinksGroups/byGroup/3",
      expect.objectContaining({
        headers: { Cookie: expect.stringContaining("auth_token=h."), "User-Agent": "Mozilla/5.0 Teste" },
      })
    );
  });

  it("403 {message} para não-administrador, com console.warn do motivo", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json([{ id_application: 9, path: "/operador" }])));

    const res = await buildApp().request("/x");

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "Acesso restrito a administradores",
      message: "Acesso restrito a administradores",
    });
    expect(console.warn).toHaveBeenCalled();
  });

  it("401 sem token no contexto", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const res = await buildApp({ id: 5 }, "").request("/x");
    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("503 quando o barramento está fora e NÃO cacheia", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("ECONNREFUSED"))
      .mockResolvedValueOnce(json(adminLinks));
    vi.stubGlobal("fetch", fetchMock);

    const app = buildApp();
    expect((await app.request("/x")).status).toBe(503);
    expect((await app.request("/x")).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("503 quando URL_AUTH_BARRAMENTO não está configurada", async () => {
    delete process.env.URL_AUTH_BARRAMENTO;
    expect((await buildApp().request("/x")).status).toBe(503);
  });

  it("503 quando o barramento responde 5xx", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({}, 502)));
    expect((await buildApp().request("/x")).status).toBe(503);
  });

  it("cacheia o resultado por usuário (2ª chamada não vai ao barramento)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(adminLinks));
    vi.stubGlobal("fetch", fetchMock);
    const app = buildApp();

    await app.request("/x");
    await app.request("/x");

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("o cache expira em 60s", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(json(adminLinks));
    vi.stubGlobal("fetch", fetchMock);
    const app = buildApp();

    await app.request("/x");
    vi.advanceTimersByTime(60_001);
    await app.request("/x");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it("sem id de usuário, usa o token como chave de cache", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(adminLinks));
    vi.stubGlobal("fetch", fetchMock);
    const app = buildApp({}, jwt({ groups_ids: [3] }));
    await app.request("/x");
    await app.request("/x");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("isAdminUser", () => {
  const token = jwt({ groups_ids: [3] });

  it("aceita /administrador e item de rota em string, e resposta {data: []}", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ data: ["/ADMINISTRADOR"] })));
    // string pura não tem id_application => negado; objeto com app 9 => ok
    expect((await isAdminUser(token, {})).admin).toBe(false);

    clearAdminCache();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ data: [{ applicationId: "9", route: "/administrador" }] })));
    expect((await isAdminUser(token, {})).admin).toBe(true);
  });

  it("ignora links de outra aplicação", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json([{ id_application: 2, path: "/admin" }])));
    expect((await isAdminUser(token, {})).admin).toBe(false);
  });

  it("usa SOMENTE os grupos do user quando houver (ignora o JWT)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(adminLinks));
    vi.stubGlobal("fetch", fetchMock);

    const result = await isAdminUser(token, { user: { id_group: 8 } });

    expect(result.admin).toBe(true);
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      "http://barramento.local/permissionsLinksGroups/byGroup/8",
    ]);
  });

  it("usa o JWT como fallback se o user não trouxer grupos", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(adminLinks));
    vi.stubGlobal("fetch", fetchMock);
    await isAdminUser(token, { id: 1 });
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      "http://barramento.local/permissionsLinksGroups/byGroup/3",
    ]);
  });

  it("consulta os grupos em paralelo, limita a 20 e envia signal de timeout", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json([]));
    vi.stubGlobal("fetch", fetchMock);
    const ids = Array.from({ length: 30 }, (_, i) => i + 1);
    await isAdminUser(token, { groups_ids: ids });
    expect(fetchMock).toHaveBeenCalledTimes(20);
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it("basta um grupo conceder /admin", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json([{ id_application: 9, path: "/operador" }]))
      .mockResolvedValueOnce(json(adminLinks));
    vi.stubGlobal("fetch", fetchMock);
    expect((await isAdminUser(token, { groups_ids: [3, 8] })).admin).toBe(true);
  });

  it("rejeita token com caracteres perigosos sem chamar o barramento", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const r = await isAdminUser("abc; auth_token=evil", { groups_ids: [3] });
    expect(r.admin).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("limita o cache a 1000 entradas", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(adminLinks));
    vi.stubGlobal("fetch", fetchMock);
    for (let i = 1; i <= 1005; i++) await isAdminUser(token, { id: i, groups_ids: [3] });
    expect(fetchMock).toHaveBeenCalledTimes(1005);
    // o mais antigo (id 1) foi descartado => nova consulta; o mais recente continua em cache
    await isAdminUser(token, { id: 1005, groups_ids: [3] });
    expect(fetchMock).toHaveBeenCalledTimes(1005);
    await isAdminUser(token, { id: 1, groups_ids: [3] });
    expect(fetchMock).toHaveBeenCalledTimes(1006);
  });

  it("nega (fail-closed) sem grupos", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const r = await isAdminUser("nao-jwt", {});
    expect(r).toEqual({ admin: false, reason: "usuário sem grupos" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("nega quando o barramento responde 4xx ou JSON inválido para o grupo", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({}, 403)));
    expect((await isAdminUser(token, {})).admin).toBe(false);

    clearAdminCache();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("<html>", { status: 200 })));
    expect((await isAdminUser(token, {})).admin).toBe(false);
  });

  it("lança BarramentoUnavailableError em erro de rede", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("down")));
    await expect(isAdminUser(token, {})).rejects.toBeInstanceOf(BarramentoUnavailableError);
  });
});

describe("helpers", () => {
  it("decodeJwtPayload decodifica base64url e tolera lixo", () => {
    expect(decodeJwtPayload(jwt({ a: 1 }))).toEqual({ a: 1 });
    expect(decodeJwtPayload("abc")).toBeNull();
    expect(decodeJwtPayload("a.%%%.c")).toBeNull();
  });

  it("extractGroupIds cobre as mesmas chaves do front (raiz e .user)", () => {
    expect(extractGroupIds({ groups_ids: ["1", 2] })).toEqual([1, 2]);
    expect(extractGroupIds({ user: { groupIds: [4] } })).toEqual([4]);
    expect(extractGroupIds({ groups: [{ id: 7 }, { group_id: 8 }] })).toEqual([7, 8]);
    expect(extractGroupIds({ user: { groups: [{ groupId: 9 }] } })).toEqual([9]);
    expect(extractGroupIds({ id_grupo: 5 })).toEqual([5]);
    expect(extractGroupIds({ user: { grupo_id: 6 } })).toEqual([6]);
    expect(extractGroupIds({})).toEqual([]);
    expect(extractGroupIds(null)).toEqual([]);
  });
});

describe("requireAppAccess", () => {
  function appFor(user: any = { id: 5 }, token: string | undefined = jwt({ groups_ids: [3] })) {
    const app = new Hono<any>();
    app.use(async (c, next) => {
      c.set("user", user);
      if (token) c.set("authToken", token);
      await next();
    });
    app.use(requireAppAccess);
    app.get("/x", (c) => c.json({ ok: true }));
    return app;
  }

  it("200 com qualquer link da aplicação 9", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json([{ id_application: 9, path: "/operador" }])));
    expect((await appFor().request("/x")).status).toBe(200);
  });

  it("403 (fail-closed) sem link da aplicação, com console.warn", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json([{ id_application: 2, path: "/operador" }])));
    const res = await appFor().request("/x");
    expect(res.status).toBe(403);
    expect(console.warn).toHaveBeenCalled();
  });

  it("403 sem grupos; 401 sem token; 503 com barramento fora", async () => {
    vi.stubGlobal("fetch", vi.fn());
    expect((await appFor({ id: 6 }, "nao-jwt").request("/x")).status).toBe(403);
    expect((await appFor({ id: 7 }, "").request("/x")).status).toBe(401);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("down")));
    expect((await appFor({ id: 8 }).request("/x")).status).toBe(503);
  });

  it("compartilha o cache de permissões com o requireAdmin (uma só consulta)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(adminLinks));
    vi.stubGlobal("fetch", fetchMock);
    await buildApp().request("/x");
    expect((await hasAppAccess(jwt({ groups_ids: [3] }), { id: 5 })).admin).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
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

