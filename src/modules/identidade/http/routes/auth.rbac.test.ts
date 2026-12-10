import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAuthProviders, registerAuthProvider } from "../../../../platform/auth/authPort.ts";
import { barramentoProvider } from "../../../../platform/auth/providers/barramentoProvider.ts";
import { Browser, createTestApp } from "../../../../test/identidadeApp.ts";
import { createHarness, seedEmpresa, seedSuperAdmin, seedUsuario, type Harness } from "../../../../test/identidadeFakes.ts";
import { AUTH_AUDIT } from "../../domain/auditEvents.ts";

const envBackup = { ...process.env };
let h: Harness;
let app: ReturnType<typeof createTestApp>;
let b: Browser;
let empresaId: number;

function setup(opts: Parameters<typeof createHarness>[0] = {}) {
  h = createHarness({ registerProvider: true, ...opts });
  app = createTestApp(h);
  b = new Browser(app);
}

beforeEach(async () => {
  process.env.AUTH_MODE = "local";
  process.env.CORS_ORIGINS = "http://app.test";
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  setup();
  empresaId = (await seedEmpresa(h, "acme")).id;
  await seedUsuario(h, empresaId, "ana@acme.com", { grants: ["app.acessar", "analytics.ler"] });
});

afterEach(() => {
  process.env = { ...envBackup };
  clearAuthProviders();
  registerAuthProvider(barramentoProvider);
  vi.restoreAllMocks();
});

const body = async (r: Response) => r.json() as Promise<any>;

describe("POST /api/auth/login", () => {
  it("200: me no corpo (sem tokens) e cookies httpOnly/SameSite=Lax; sga_rt só em /api/auth", async () => {
    const res = await b.login("acme", "ana@acme.com", "senha-correta-123");
    expect(res.status).toBe(200);
    const json = await body(res);
    expect(json).toMatchObject({ usuario: { email: "ana@acme.com" }, empresa: { slug: "acme" }, permissoes: ["analytics.ler", "app.acessar"] });
    expect(JSON.stringify(json)).not.toMatch(/token|jwt|hash/i);
    const cookies = res.headers.getSetCookie();
    const at = cookies.find((c) => c.startsWith("sga_at="))!;
    const rt = cookies.find((c) => c.startsWith("sga_rt="))!;
    for (const c of [at, rt]) {
      expect(c).toMatch(/HttpOnly/i);
      expect(c).toMatch(/SameSite=Lax/i);
    }
    expect(at).toMatch(/Path=\/(;|$)/);
    expect(rt).toMatch(/Path=\/api\/auth/);
    expect(at).toMatch(/Max-Age=\d+/);
    expect(at).not.toMatch(/Secure/i); // harness em modo dev
  });

  it("cookies Secure fora de dev", async () => {
    setup({ secureCookies: true });
    await seedEmpresa(h, "acme");
    await seedUsuario(h, 1, "ana@acme.com");
    const res = await b.login("acme", "ana@acme.com", "senha-correta-123");
    for (const c of res.headers.getSetCookie()) expect(c).toMatch(/Secure/i);
  });

  it("login unificado: SEM empresa no corpo; a empresa vem do e-mail (usuários de A e de B)", async () => {
    const beta = await seedEmpresa(h, "beta");
    await seedUsuario(h, beta.id, "bia@beta.com", { grants: ["app.acessar"] });
    const ra = await new Browser(app).loginUnificado("ana@acme.com", "senha-correta-123");
    const rb = await new Browser(app).loginUnificado("BIA@beta.com", "senha-correta-123");
    expect(ra.status).toBe(200);
    expect(rb.status).toBe(200);
    expect((await body(ra)).empresa.slug).toBe("acme");
    expect((await body(rb)).empresa.slug).toBe("beta");
  });

  it("campo LEGADO: 'empresa' e 'slug' opcionais só restringem; errado => 401 genérico", async () => {
    await seedEmpresa(h, "beta");
    const post = (extra: object) => new Browser(app).post("/api/auth/login", { email: "ana@acme.com", senha: "senha-correta-123", ...extra });
    expect((await post({ empresa: "acme" })).status).toBe(200);
    expect((await post({ slug: "acme" })).status).toBe(200);
    const errado = await post({ empresa: "beta" });
    expect(errado.status).toBe(401);
    expect(await body(errado)).toEqual({ error: "Credenciais inválidas", message: "Credenciais inválidas", code: "INVALID_CREDENTIALS" });
  });

  it("super-admin entra por /api/auth/login (sessão de plataforma, isSuperAdmin, empresa null) e a rota legada de plataforma segue valendo", async () => {
    await seedSuperAdmin(h);
    const sa = new Browser(app);
    const r = await sa.loginUnificado("root@plataforma.com", "super-senha-123");
    expect(r.status).toBe(200);
    expect(await body(r)).toMatchObject({ empresa: null, usuario: { isSuperAdmin: true }, permissoes: ["plataforma.empresas.gerir"] });
    expect((await sa.get("/api/platform/empresas")).status).toBe(200);
    expect((await new Browser(app).loginPlataforma("root@plataforma.com", "super-senha-123")).status).toBe(200);
    expect((await new Browser(app).loginPlataforma("ana@acme.com", "senha-correta-123")).status).toBe(401); // empresa não entra pela plataforma
  });

  it("e-mail do super-admin e de empresa compartilham o MESMO limite por e-mail nas duas rotas (sem dobrar tentativas)", async () => {
    setup({ limits: { loginEmail: 2, loginIp: 100 } });
    await seedEmpresa(h, "acme");
    expect((await new Browser(app).loginUnificado("alvo@x.com", "x")).status).toBe(401);
    expect((await new Browser(app).loginPlataforma("alvo@x.com", "x")).status).toBe(401);
    expect((await new Browser(app).loginUnificado("alvo@x.com", "x")).status).toBe(429);
    expect((await new Browser(app).loginPlataforma("alvo@x.com", "x")).status).toBe(429);
  });

  it("401 IDÊNTICO (corpo e sem cookies) para inexistente, senha errada, slug legado errado, sem empresa e bloqueado", async () => {
    const respostas: string[] = [];
    const tentativas: Array<[string | undefined, string, string]> = [
      ["acme", "nao@existe.com", "qualquer-senha-1"],
      ["acme", "ana@acme.com", "senha-errada-123"],
      ["outra", "ana@acme.com", "senha-correta-123"],
      [undefined, "nao@existe.com", "qualquer-senha-1"],
      [undefined, "ana@acme.com", "senha-errada-123"],
    ];
    for (const [s, e, p] of tentativas) {
      const r = await new Browser(app).login(s, e, p);
      expect(r.status).toBe(401);
      expect(r.headers.getSetCookie().every((c) => /Max-Age=0|=;/.test(c))).toBe(true);
      respostas.push(JSON.stringify(await body(r)));
    }
    for (let i = 0; i < 5; i++) await new Browser(app).login("acme", "ana@acme.com", "senha-errada-123");
    const bloqueado = await new Browser(app).login("acme", "ana@acme.com", "senha-correta-123");
    expect(bloqueado.status).toBe(401);
    respostas.push(JSON.stringify(await body(bloqueado)));
    expect(new Set(respostas).size).toBe(1);
    expect(JSON.parse(respostas[0])).toEqual({ error: "Credenciais inválidas", message: "Credenciais inválidas", code: "INVALID_CREDENTIALS" });
    expect(h.store.auditEvents(AUTH_AUDIT.LOGIN_LOCKED)).toHaveLength(1);
  });

  it("400 genérico para corpo inválido/ausente (sem detalhes)", async () => {
    for (const payload of [{}, { email: "a@b.co" }, { email: 5, senha: "x" }, { email: "a@b.co", senha: "x".repeat(200) }]) {
      const r = await b.post("/api/auth/login", payload);
      expect(r.status).toBe(400);
      expect(await body(r)).toEqual({ error: "Dados inválidos", message: "Dados inválidos", code: "VALIDATION" });
    }
    const raw = await app.request("/api/auth/login", { method: "POST", body: "{nao-json" });
    expect(raw.status).toBe(400);
  });

  it("corpo grande demais => 413", async () => {
    const r = await b.post("/api/auth/login", { email: "a@b.co", senha: "x", lixo: "y".repeat(20_000) });
    expect(r.status).toBe(413);
  });

  it("rate limit por e-mail (a chave vem da entrada: existente ou não, mesma resposta) e por IP", async () => {
    setup({ limits: { loginEmail: 3, loginIp: 5 } });
    await seedEmpresa(h, "acme");
    for (let i = 0; i < 3; i++) expect((await b.login("acme", "alvo@acme.com", "x")).status).toBe(401);
    const limitado = await b.login("acme", "alvo@acme.com", "x");
    expect(limitado.status).toBe(429);
    expect(limitado.headers.get("retry-after")).toBeTruthy();
    expect((await body(limitado)).code).toBe("RATE_LIMITED");
    // por IP: e-mails diferentes, mesmo IP (rede "unknown" nos testes)
    setup({ limits: { loginEmail: 100, loginIp: 2 } });
    expect((await b.login("acme", "a@x.com", "x")).status).toBe(401);
    expect((await b.login("acme", "b@x.com", "x")).status).toBe(401);
    expect((await b.login("acme", "c@x.com", "x")).status).toBe(429);
  });

  it("rate limit por (IP, alvo): um IP martelando uma conta não esgota o login do usuário legítimo de OUTRO IP", async () => {
    process.env.TRUST_PROXY_HOPS = "1";
    setup({ limits: { loginIpEmail: 3, loginEmail: 6, loginIp: 1000 } });
    await seedEmpresa(h, "acme");
    const de = (ip: string, slug = "acme", email = "alvo@acme.com") => b.request("POST", "/api/auth/login", { slug, email, senha: "x" }, { "x-forwarded-for": ip });
    for (let i = 0; i < 3; i++) expect((await de("203.0.113.1")).status).toBe(401);
    expect((await de("203.0.113.1")).status).toBe(429); // o atacante esgotou só o próprio orçamento IP+alvo
    expect((await de("203.0.113.2")).status).toBe(401); // outro IP segue passando
    // alvo isolado tem limiar MAIS ALTO: ataque distribuído (muitos IPs) acaba barrado
    let barrado = 0;
    for (let i = 10; i < 40; i++) if ((await de(`198.51.100.${i}`)).status === 429) barrado++;
    expect(barrado).toBeGreaterThan(0);
    // o IP+alvo barrado não consumiu o orçamento do alvo: outro e-mail no mesmo IP bloqueado por IP+alvo passa
    expect((await de("203.0.113.1", "acme", "outro@acme.com")).status).toBe(401);
  });

  it("CSRF: Origin fora da allowlist => 403; sem Origin passa", async () => {
    const r = await new Browser(app, "http://evil.test").login("acme", "ana@acme.com", "senha-correta-123");
    expect(r.status).toBe(403);
    expect((await new Browser(app, "http://app.test").login("acme", "ana@acme.com", "senha-correta-123")).status).toBe(200);
  });

  it("modo barramento (padrão): /api/auth/* e /api/platform/* respondem 404", async () => {
    delete process.env.AUTH_MODE;
    for (const [m, p] of [["POST", "/api/auth/login"], ["GET", "/api/auth/me"], ["POST", "/api/platform/auth/login"], ["GET", "/api/admin/usuarios"], ["GET", "/api/admin/roles"]] as const) {
      expect((await b.request(m, p, m === "POST" ? {} : undefined)).status).toBe(404);
    }
  });
});

describe("GET /api/auth/me e sessão", () => {
  it("401 sem cookie, com token adulterado e com access expirado; 200 com sessão", async () => {
    expect((await new Browser(app).get("/api/auth/me")).status).toBe(401);
    await b.login("acme", "ana@acme.com", "senha-correta-123");
    const me = await b.get("/api/auth/me");
    expect(me.status).toBe(200);
    expect(await body(me)).toMatchObject({ usuario: { email: "ana@acme.com" }, permissoes: ["analytics.ler", "app.acessar"] });

    const fake = new Browser(app);
    fake.set("sga_at", `${b.value("sga_at")}x`);
    expect((await fake.get("/api/auth/me")).status).toBe(401);

    h.clock.advance(16 * 60_000);
    const expirado = await b.get("/api/auth/me");
    expect(expirado.status).toBe(401);
    expect(await body(expirado)).toEqual({ message: "Token inválido" });
  });

  it("o JWT não carrega permissões nem dados sensíveis", async () => {
    await b.login("acme", "ana@acme.com", "senha-correta-123");
    const payload = JSON.parse(Buffer.from(b.value("sga_at")!.split(".")[1], "base64url").toString());
    expect(Object.keys(payload).sort()).toEqual(["aud", "emp", "exp", "iat", "iss", "sid", "sub", "ver"]);
  });

  it("mudança de acesso invalida o access em circulação (ver) até o refresh", async () => {
    await b.login("acme", "ana@acme.com", "senha-correta-123");
    expect((await b.get("/api/negocio")).status).toBe(200);
    const ana = (await h.uow.repos.usuarios.findByEmailGlobal("ana@acme.com"))!;
    await h.uow.repos.usuarios.update(empresaId, ana.id, { bumpVersion: true });
    h.identidade.caches.invalidateAll();
    expect((await b.get("/api/negocio")).status).toBe(401);
    expect((await b.post("/api/auth/refresh")).status).toBe(200);
    expect((await b.get("/api/negocio")).status).toBe(200);
  });

  it("usuário desativado perde o acesso (mesmo com access válido) e a empresa inativa também", async () => {
    await b.login("acme", "ana@acme.com", "senha-correta-123");
    const ana = (await h.uow.repos.usuarios.findByEmailGlobal("ana@acme.com"))!;
    await h.uow.repos.usuarios.update(empresaId, ana.id, { isActive: false });
    h.identidade.caches.invalidateAll();
    expect((await b.get("/api/negocio")).status).toBe(401);
    await h.uow.repos.usuarios.update(empresaId, ana.id, { isActive: true });
    await h.uow.repos.empresas.update(empresaId, { isActive: false });
    expect((await b.get("/api/negocio")).status).toBe(401);
  });

  it("contexto de tenant = empresa do token", async () => {
    await b.login("acme", "ana@acme.com", "senha-correta-123");
    expect(await body(await b.get("/api/negocio"))).toEqual({ empresaId });
  });
});

describe("POST /api/auth/refresh e logout", () => {
  it("rotaciona: novos cookies; o refresh antigo reutilizado => 401, cookies removidos e família revogada", async () => {
    await b.login("acme", "ana@acme.com", "senha-correta-123");
    const rtAntigo = b.value("sga_rt")!;
    const r = await b.post("/api/auth/refresh");
    expect(r.status).toBe(200);
    expect(b.value("sga_rt")).not.toBe(rtAntigo);

    h.clock.advance(10_001); // fora da carência do refresh: reapresentar o antigo é reuso (roubo)
    const ladrao = new Browser(app);
    ladrao.set("sga_rt", rtAntigo, "/api/auth");
    const reuso = await ladrao.post("/api/auth/refresh");
    expect(reuso.status).toBe(401);
    expect(ladrao.value("sga_rt")).toBeUndefined();
    // o refresh legítimo mais novo também caiu (família inteira)
    expect((await b.post("/api/auth/refresh")).status).toBe(401);
    expect(b.value("sga_rt")).toBeUndefined();
  });

  it("carência: o refresh antigo reapresentado logo em seguida (2 abas) => 200 só com novo access, sga_rt intacto e família viva", async () => {
    await b.login("acme", "ana@acme.com", "senha-correta-123");
    const rtAntigo = b.value("sga_rt")!;
    expect((await b.post("/api/auth/refresh")).status).toBe(200);
    const rtNovo = b.value("sga_rt")!;
    const aba2 = new Browser(app);
    aba2.set("sga_rt", rtAntigo, "/api/auth");
    const r = await aba2.post("/api/auth/refresh");
    expect(r.status).toBe(200);
    expect(aba2.value("sga_at")).toBeTruthy();
    expect(aba2.value("sga_rt")).toBe(rtAntigo); // nenhum refresh novo foi emitido
    expect(r.headers.getSetCookie().some((c) => c.startsWith("sga_rt="))).toBe(false);
    expect((await aba2.get("/api/negocio")).status).toBe(200);
    expect(b.value("sga_rt")).toBe(rtNovo);
    expect((await b.post("/api/auth/refresh")).status).toBe(200); // o refresh vigente continua válido
  });

  it("sem cookie de refresh => 401; o refresh não vai em outros caminhos (Path)", async () => {
    expect((await new Browser(app).post("/api/auth/refresh")).status).toBe(401);
    await b.login("acme", "ana@acme.com", "senha-correta-123");
    const spy = await app.request("/api/negocio", { headers: { cookie: `sga_at=${b.value("sga_at")}` } });
    expect(spy.status).toBe(200);
  });

  it("logout: limpa cookies, revoga a sessão e o access antigo deixa de valer", async () => {
    await b.login("acme", "ana@acme.com", "senha-correta-123");
    const at = b.value("sga_at")!;
    const rt = b.value("sga_rt")!;
    const r = await b.post("/api/auth/logout");
    expect(r.status).toBe(200);
    expect(b.value("sga_at")).toBeUndefined();
    expect(b.value("sga_rt")).toBeUndefined();
    const velho = new Browser(app);
    velho.set("sga_at", at);
    expect((await velho.get("/api/auth/me")).status).toBe(401);
    const velhoRt = new Browser(app);
    velhoRt.set("sga_rt", rt, "/api/auth");
    expect((await velhoRt.post("/api/auth/refresh")).status).toBe(401);
    expect((await new Browser(app).post("/api/auth/logout")).status).toBe(200); // idempotente
  });
});

describe("troca de senha / primeiro acesso", () => {
  beforeEach(async () => {
    await seedUsuario(h, empresaId, "nova@acme.com", { mustChangePassword: true, grants: ["app.acessar", "usuarios.gerir"] });
  });

  it("must_change_password: só /api/auth/* funciona (403 no resto) até trocar a senha", async () => {
    const login = await b.login("acme", "nova@acme.com", "senha-correta-123");
    expect((await body(login)).usuario.mustChangePassword).toBe(true);
    const bloqueada = await b.get("/api/negocio");
    expect(bloqueada.status).toBe(403);
    expect(await body(bloqueada)).toEqual({ message: "Troca de senha obrigatória" });
    expect((await b.get("/api/admin/usuarios")).status).toBe(403);
    expect((await b.get("/api/auth/me")).status).toBe(200);

    const troca = await b.post("/api/auth/trocar-senha", { senhaAtual: "senha-correta-123", novaSenha: "outra-senha-456" });
    expect(troca.status).toBe(200);
    expect((await body(troca)).usuario.mustChangePassword).toBe(false);
    expect((await b.get("/api/negocio")).status).toBe(200);
  });

  it("trocar-senha: 401 sem sessão, 400 corpo inválido, 422 atual errada/fraca; a senha antiga deixa de valer", async () => {
    expect((await new Browser(app).post("/api/auth/trocar-senha", { senhaAtual: "x", novaSenha: "y" })).status).toBe(401);
    await b.login("acme", "nova@acme.com", "senha-correta-123");
    expect((await b.post("/api/auth/trocar-senha", {})).status).toBe(400);
    expect((await b.post("/api/auth/trocar-senha", { senhaAtual: "errada-errada-1", novaSenha: "outra-senha-456" })).status).toBe(422);
    const fraca = await b.post("/api/auth/trocar-senha", { senhaAtual: "senha-correta-123", novaSenha: "curta" });
    expect(fraca.status).toBe(422);
    expect((await body(fraca)).code).toBe("WEAK_PASSWORD");
    expect((await b.post("/api/auth/trocar-senha", { senhaAtual: "senha-correta-123", novaSenha: "outra-senha-456" })).status).toBe(200);
    expect((await new Browser(app).login("acme", "nova@acme.com", "senha-correta-123")).status).toBe(401);
    expect((await new Browser(app).login("acme", "nova@acme.com", "outra-senha-456")).status).toBe(200);
  });

  it("trocar-senha tem rate limit por usuário", async () => {
    setup({ limits: { trocarSenha: 3 } });
    const e = await seedEmpresa(h, "acme");
    await seedUsuario(h, e.id, "nova@acme.com", { mustChangePassword: true });
    await b.login("acme", "nova@acme.com", "senha-correta-123");
    for (let i = 0; i < 3; i++) expect((await b.post("/api/auth/trocar-senha", { senhaAtual: "errada-errada-1", novaSenha: "outra-senha-456" })).status).toBe(422);
    const limitado = await b.post("/api/auth/trocar-senha", { senhaAtual: "senha-correta-123", novaSenha: "outra-senha-456" });
    expect(limitado.status).toBe(429);
  });
});

describe("super-admin e dados de negócio", () => {
  it("super-admin NÃO acessa dados de negócio (rota com permissão => 403; rota só autenticada => sem contexto de tenant, falha fechada)", async () => {
    await seedSuperAdmin(h);
    const sa = new Browser(app);
    expect((await sa.loginPlataforma("root@plataforma.com", "super-senha-123")).status).toBe(200);
    expect((await sa.get("/api/negocio")).status).toBe(403);
    const aberto = await sa.get("/api/aberto-autenticado");
    expect(aberto.status).toBe(403); // TenantContextError => 403 genérico (não 500)
    expect(JSON.stringify(await body(aberto))).not.toMatch(/"empresaId":\d/);
    expect((await sa.get("/api/admin/usuarios")).status).toBe(403);
    expect((await sa.get("/api/admin/roles")).status).toBe(403);
    expect((await sa.get("/api/admin/auditoria")).status).toBe(403);
  });

  it("super-admin tem /api/auth/me próprio (empresa null, só escopo de plataforma)", async () => {
    await seedSuperAdmin(h);
    const sa = new Browser(app);
    await sa.loginPlataforma("root@plataforma.com", "super-senha-123");
    expect(await body(await sa.get("/api/auth/me"))).toMatchObject({ empresa: null, permissoes: ["plataforma.empresas.gerir"], usuario: { isSuperAdmin: true } });
  });
});
