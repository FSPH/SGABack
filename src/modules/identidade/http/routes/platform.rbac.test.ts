import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAuthProviders, registerAuthProvider } from "../../../../platform/auth/authPort.ts";
import { barramentoProvider } from "../../../../platform/auth/providers/barramentoProvider.ts";
import { Browser, createTestApp } from "../../../../test/identidadeApp.ts";
import { createHarness, seedEmpresa, seedSuperAdmin, seedUsuario, type Harness } from "../../../../test/identidadeFakes.ts";

const envBackup = { ...process.env };
let h: Harness;
let app: ReturnType<typeof createTestApp>;
let sa: Browser;
const body = async (r: Response) => r.json() as Promise<any>;

const NOVA = {
  nome: "Hemo Norte", slug: "hemo-norte", permissoesTeto: ["app.acessar", "usuarios.gerir", "papeis.gerir", "cadastros.salas.escrever"],
  admin: { nome: "Admin Norte", email: "admin@norte.com", senhaInicial: "senha-inicial-1" },
};

beforeEach(async () => {
  process.env.AUTH_MODE = "local";
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  h = createHarness({ registerProvider: true });
  app = createTestApp(h);
  await seedSuperAdmin(h);
  sa = new Browser(app);
  expect((await sa.loginPlataforma("root@plataforma.com", "super-senha-123")).status).toBe(200);
});

afterEach(() => {
  process.env = { ...envBackup };
  clearAuthProviders();
  registerAuthProvider(barramentoProvider);
  vi.restoreAllMocks();
});

const ROTAS: Array<[string, string]> = [
  ["GET", "/api/platform/permissoes"],
  ["GET", "/api/platform/auditoria"],
  ["GET", "/api/platform/empresas"],
  ["POST", "/api/platform/empresas"],
  ["GET", "/api/platform/empresas/1"],
  ["PATCH", "/api/platform/empresas/1"],
  ["PUT", "/api/platform/empresas/1/teto"],
  ["GET", "/api/platform/empresas/1/roles"],
  ["POST", "/api/platform/empresas/1/roles"],
  ["GET", "/api/platform/empresas/1/roles/1"],
  ["PATCH", "/api/platform/empresas/1/roles/1"],
  ["DELETE", "/api/platform/empresas/1/roles/1"],
  ["POST", "/api/platform/empresas/1/roles/1/clonar"],
  ["GET", "/api/platform/empresas/1/usuarios"],
  ["POST", "/api/platform/empresas/1/usuarios"],
  ["GET", "/api/platform/empresas/1/usuarios/1"],
  ["PATCH", "/api/platform/empresas/1/usuarios/1"],
  ["POST", "/api/platform/empresas/1/usuarios/1/desativar"],
  ["POST", "/api/platform/empresas/1/usuarios/1/ativar"],
  ["POST", "/api/platform/empresas/1/usuarios/1/desbloquear"],
  ["POST", "/api/platform/empresas/1/usuarios/1/redefinir-senha"],
];

describe("RBAC de /api/platform/*", () => {
  it("sem sessão => 401; usuário de empresa (mesmo administrador com tudo) => 403", async () => {
    const e = await seedEmpresa(h, "acme");
    await seedUsuario(h, e.id, "adm@acme.com", { isEmpresaAdmin: true });
    const adm = new Browser(app);
    await adm.login("acme", "adm@acme.com", "senha-correta-123");
    const anon = new Browser(app);
    for (const [m, p] of ROTAS) {
      expect((await anon.request(m, p, m === "GET" ? undefined : {})).status, `anon ${m} ${p}`).toBe(401);
      expect((await adm.request(m, p, m === "GET" ? undefined : {})).status, `adm ${m} ${p}`).toBe(403);
    }
  });

  it("super-admin passa em todas (nunca 401/403)", async () => {
    for (const [m, p] of ROTAS) expect([401, 403], `${m} ${p}`).not.toContain((await sa.request(m, p, m === "GET" ? undefined : {})).status);
  });

  it("login de plataforma: 401 genérico para usuário de empresa e senha errada; modo barramento => 404", async () => {
    const e = await seedEmpresa(h, "acme");
    await seedUsuario(h, e.id, "adm@acme.com", { isEmpresaAdmin: true });
    const r1 = await new Browser(app).loginPlataforma("adm@acme.com", "senha-correta-123");
    const r2 = await new Browser(app).loginPlataforma("root@plataforma.com", "errada-errada-1");
    const r3 = await new Browser(app).loginPlataforma("ninguem@x.com", "errada-errada-1");
    for (const r of [r1, r2, r3]) expect(r.status).toBe(401);
    expect(await body(r1)).toEqual(await body(r2));
    expect((await new Browser(app).post("/api/platform/auth/login", { email: 5 })).status).toBe(400);
    delete process.env.AUTH_MODE;
    expect((await new Browser(app).loginPlataforma("root@plataforma.com", "super-senha-123")).status).toBe(404);
  });
});

describe("bloqueio do super-admin e trilha da plataforma", () => {
  it("5 senhas erradas bloqueiam o super-admin; a trilha /api/platform/auditoria mostra login.locked (só eventos sem empresa)", async () => {
    const e = await seedEmpresa(h, "acme");
    await seedUsuario(h, e.id, "adm@acme.com", { isEmpresaAdmin: true });
    await new Browser(app).login("acme", "adm@acme.com", "errada-errada-1"); // evento de empresa: fora da trilha da plataforma
    for (let i = 0; i < 5; i++) expect((await new Browser(app).loginPlataforma("root@plataforma.com", "errada-errada-1")).status).toBe(401);
    expect((await new Browser(app).loginPlataforma("root@plataforma.com", "super-senha-123")).status).toBe(401); // bloqueado: genérico
    const trilha = await body(await sa.get("/api/platform/auditoria?event=login.locked"));
    expect(trilha.total).toBe(1);
    expect(trilha.items[0]).toMatchObject({ event: "login.locked", empresaId: null, details: { escopo: "plataforma" } });
    const todos = await body(await sa.get("/api/platform/auditoria"));
    expect(todos.items.every((i: any) => i.empresaId === null)).toBe(true);
    expect(JSON.stringify(todos)).not.toMatch(/hash/i);
  });
});

describe("empresas (super-admin)", () => {
  it("cria empresa + primeiro admin + teto; o admin entra por slug e troca a senha no 1º acesso", async () => {
    const r = await sa.post("/api/platform/empresas", NOVA);
    expect(r.status).toBe(201);
    const { empresa, admin } = await body(r);
    expect(empresa).toMatchObject({ slug: "hemo-norte", permissoesTeto: [...NOVA.permissoesTeto].sort() });
    expect(admin).toMatchObject({ empresaId: empresa.id, isEmpresaAdmin: true, mustChangePassword: true });

    const adm = new Browser(app);
    const login = await adm.login("hemo-norte", "admin@norte.com", "senha-inicial-1");
    expect(login.status).toBe(200);
    expect((await body(login)).permissoes).toEqual(["app.acessar", "cadastros.salas.escrever", "cadastros.salas.ler", "papeis.gerir", "papeis.ler", "usuarios.gerir", "usuarios.ler"]);
    expect((await adm.get("/api/admin/usuarios")).status).toBe(403); // troca obrigatória
    expect((await adm.post("/api/auth/trocar-senha", { senhaAtual: "senha-inicial-1", novaSenha: "senha-definitiva-9" })).status).toBe(200);
    expect((await adm.get("/api/admin/usuarios")).status).toBe(200);
  });

  it("valida: slug repetido 409, teto desconhecido/platformOnly 422, corpo inválido 400", async () => {
    await sa.post("/api/platform/empresas", NOVA);
    expect((await sa.post("/api/platform/empresas", { ...NOVA, admin: { ...NOVA.admin, email: "outro@norte.com" } })).status).toBe(409);
    expect((await sa.post("/api/platform/empresas", { ...NOVA, slug: "outra", permissoesTeto: ["x.y"] })).status).toBe(422);
    expect((await sa.post("/api/platform/empresas", { ...NOVA, slug: "outra", permissoesTeto: ["plataforma.empresas.gerir"] })).status).toBe(422);
    expect((await sa.post("/api/platform/empresas", { nome: "x" })).status).toBe(400);
    expect((await sa.post("/api/platform/empresas", { ...NOVA, slug: "api" })).status).toBe(400); // slug reservado
  });

  it("CNPJ: máscara aceita e gravada só com dígitos; inválido 422 (não 500); duplicado 409; vazio => null", async () => {
    const ok = await sa.post("/api/platform/empresas", { ...NOVA, cnpj: "94.005.318/0001-09" });
    expect(ok.status).toBe(201);
    expect((await body(ok)).empresa.cnpj).toBe("94005318000109");
    const ruim = await sa.post("/api/platform/empresas", { ...NOVA, slug: "outra", cnpj: "123" });
    expect(ruim.status).toBe(422);
    expect(await body(ruim)).toMatchObject({ code: "VALIDATION", message: "CNPJ inválido: informe 14 dígitos" });
    expect((await sa.post("/api/platform/empresas", { ...NOVA, slug: "outra", cnpj: "94005318000109" })).status).toBe(409);
    const vazio = await sa.post("/api/platform/empresas", { ...NOVA, slug: "vazia", cnpj: "", admin: { ...NOVA.admin, email: "admin@vazia.com" } });
    expect((await body(vazio)).empresa.cnpj).toBeNull();
  });

  it("lista, obtém, atualiza, define teto (reflete no acesso) e desativa (derruba a sessão)", async () => {
    const { empresa } = await body(await sa.post("/api/platform/empresas", NOVA));
    expect((await body(await sa.get("/api/platform/empresas"))).items.map((e: any) => e.id)).toEqual([empresa.id]);
    expect((await sa.get(`/api/platform/empresas/${empresa.id}`)).status).toBe(200);
    expect((await sa.get("/api/platform/empresas/999")).status).toBe(404);
    expect((await sa.get("/api/platform/empresas/abc")).status).toBe(400);
    expect(await body(await sa.patch(`/api/platform/empresas/${empresa.id}`, { nome: "Hemo Norte 2" }))).toMatchObject({ nome: "Hemo Norte 2" });

    // o admin da empresa entra e perde permissões quando o teto diminui
    const adm = new Browser(app);
    await h.uow.repos.usuarios.update(empresa.id, 2, { mustChangePassword: false });
    await adm.login("hemo-norte", "admin@norte.com", "senha-inicial-1");
    expect((await body(await adm.get("/api/auth/me"))).permissoes).toContain("papeis.gerir");
    const t = await sa.put(`/api/platform/empresas/${empresa.id}/teto`, { permissoes: ["app.acessar"] });
    expect(t.status).toBe(200);
    expect((await adm.get("/api/auth/me")).status).toBe(401); // ver mudou
    await adm.post("/api/auth/refresh");
    expect((await body(await adm.get("/api/auth/me"))).permissoes).toEqual(["app.acessar"]);
    expect((await sa.put(`/api/platform/empresas/${empresa.id}/teto`, { permissoes: ["nope.x"] })).status).toBe(422);

    await sa.patch(`/api/platform/empresas/${empresa.id}`, { isActive: false });
    expect((await adm.get("/api/auth/me")).status).toBe(401);
    expect((await adm.post("/api/auth/refresh")).status).toBe(401);
    expect((await new Browser(app).login("hemo-norte", "admin@norte.com", "senha-inicial-1")).status).toBe(401);
  });
});

describe("super-admin cria papéis e usuários de cada empresa (granular, dentro do teto)", () => {
  let empresaId: number;
  beforeEach(async () => {
    empresaId = (await body(await sa.post("/api/platform/empresas", NOVA))).empresa.id;
  });

  it("papéis: qualquer combinação do catálogo dentro do teto; fora do teto 403; platformOnly 403; desconhecida 422", async () => {
    const base = `/api/platform/empresas/${empresaId}/roles`;
    expect((await body(await sa.get(base))).items).toEqual([]);
    const r = await sa.post(base, { nome: "Salas", permissoes: ["cadastros.salas.escrever", "app.acessar"] });
    expect(r.status).toBe(201);
    const role = await body(r);
    expect((await sa.post(base, { nome: "Fora", permissoes: ["analytics.ler"] })).status).toBe(403);
    expect((await sa.post(base, { nome: "Plat", permissoes: ["plataforma.empresas.gerir"] })).status).toBe(403);
    expect((await sa.post(base, { nome: "Desc", permissoes: ["a.b"] })).status).toBe(422);
    expect((await sa.get(`${base}/${role.id}`)).status).toBe(200);
    expect((await sa.patch(`${base}/${role.id}`, { permissoes: ["app.acessar"] })).status).toBe(200);
    expect((await sa.post(`${base}/${role.id}/clonar`, {})).status).toBe(201);
    expect((await sa.delete(`${base}/${role.id}`)).status).toBe(200);
    expect((await sa.get("/api/platform/empresas/999/roles")).status).toBe(404);
  });

  it("papel de uma empresa não é visível/editável pelo path de OUTRA empresa (404)", async () => {
    const rr = await sa.post("/api/platform/empresas", { ...NOVA, slug: "hemo-sul", admin: { ...NOVA.admin, email: "admin@sul.com" } });
    const outra = (await body(rr)).empresa.id;
    const role = await body(await sa.post(`/api/platform/empresas/${empresaId}/roles`, { nome: "Papel R", permissoes: ["app.acessar"] }));
    expect((await sa.get(`/api/platform/empresas/${outra}/roles/${role.id}`)).status).toBe(404);
    expect((await sa.delete(`/api/platform/empresas/${outra}/roles/${role.id}`)).status).toBe(404);
    expect((await body(await sa.get(`/api/platform/empresas/${outra}/roles`))).items).toEqual([]);
  });

  it("usuários: cria com papel, lista, protege o ÚLTIMO administrador (409) e desbloqueia", async () => {
    const base = `/api/platform/empresas/${empresaId}/usuarios`;
    const role = await body(await sa.post(`/api/platform/empresas/${empresaId}/roles`, { nome: "Papel R", permissoes: ["app.acessar"] }));
    const c = await sa.post(base, { nome: "Op", email: "op@norte.com", senhaInicial: "senha-inicial-1", roleIds: [role.id] });
    expect(c.status).toBe(201);
    const lista = await body(await sa.get(base));
    expect(lista.total).toBe(2);
    const adminId = lista.items.find((u: any) => u.isEmpresaAdmin).id;
    const ultimo = await sa.post(`${base}/${adminId}/desativar`);
    expect(ultimo.status).toBe(409);
    expect((await body(ultimo)).code).toBe("LAST_ADMIN");
    expect((await sa.patch(`${base}/${adminId}`, { isEmpresaAdmin: false })).status).toBe(409);
    expect(h.store.users.get(adminId)!.isActive).toBe(true);
    await h.uow.repos.usuarios.update(empresaId, adminId, { failedAttempts: 5, lockedUntil: new Date(Date.now() + 60_000) });
    expect((await body(await sa.post(`${base}/${adminId}/desbloquear`))).bloqueado).toBe(false);
    expect((await sa.post(`${base}/${adminId}/redefinir-senha`, { novaSenha: "nova-senha-123" })).status).toBe(200);
  });

  it("usuário de outra empresa pelo path errado => 404", async () => {
    const outra = (await body(await sa.post("/api/platform/empresas", { ...NOVA, slug: "hemo-sul", admin: { ...NOVA.admin, email: "admin@sul.com" } }))).empresa.id;
    const ub = [...h.store.users.values()].find((u) => u.empresaId === outra)!;
    expect((await sa.get(`/api/platform/empresas/${empresaId}/usuarios/${ub.id}`)).status).toBe(404);
    expect((await sa.post(`/api/platform/empresas/${empresaId}/usuarios/${ub.id}/desativar`)).status).toBe(404);
  });

  it("catálogo de plataforma inclui platformOnly", async () => {
    const flat = (await body(await sa.get("/api/platform/permissoes"))).modulos.flatMap((m: any) => m.permissoes);
    expect(flat.find((p: any) => p.key === "plataforma.empresas.gerir")).toMatchObject({ platformOnly: true });
  });
});
