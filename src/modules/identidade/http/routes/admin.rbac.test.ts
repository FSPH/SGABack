import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAuthProviders, registerAuthProvider } from "../../../../platform/auth/authPort.ts";
import { barramentoProvider } from "../../../../platform/auth/providers/barramentoProvider.ts";
import { Browser, createTestApp } from "../../../../test/identidadeApp.ts";
import { createHarness, seedEmpresa, seedSuperAdmin, seedUsuario, type Harness } from "../../../../test/identidadeFakes.ts";

const envBackup = { ...process.env };
let h: Harness;
let app: ReturnType<typeof createTestApp>;
let A: number;
let B: number;

const SENHA = "senha-correta-123";
const body = async (r: Response) => r.json() as Promise<any>;

async function sessao(slug: string, email: string): Promise<Browser> {
  const br = new Browser(app);
  const r = await br.login(slug, email, SENHA);
  expect(r.status).toBe(200);
  return br;
}

beforeEach(async () => {
  process.env.AUTH_MODE = "local";
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  h = createHarness({ registerProvider: true });
  app = createTestApp(h);
  A = (await seedEmpresa(h, "acme")).id;
  B = (await seedEmpresa(h, "beta")).id;
});

afterEach(() => {
  process.env = { ...envBackup };
  clearAuthProviders();
  registerAuthProvider(barramentoProvider);
  vi.restoreAllMocks();
});

// [método, caminho, permissão exigida]
const ROTAS: Array<[string, string, "ler" | "gerir", string]> = [
  ["GET", "/api/admin/usuarios", "ler", "usuarios"],
  ["GET", "/api/admin/usuarios/1", "ler", "usuarios"],
  ["POST", "/api/admin/usuarios", "gerir", "usuarios"],
  ["PATCH", "/api/admin/usuarios/1", "gerir", "usuarios"],
  ["PUT", "/api/admin/usuarios/1", "gerir", "usuarios"],
  ["POST", "/api/admin/usuarios/1/desativar", "gerir", "usuarios"],
  ["POST", "/api/admin/usuarios/1/ativar", "gerir", "usuarios"],
  ["POST", "/api/admin/usuarios/1/desbloquear", "gerir", "usuarios"],
  ["POST", "/api/admin/usuarios/1/redefinir-senha", "gerir", "usuarios"],
  ["GET", "/api/admin/roles", "ler", "papeis"],
  ["GET", "/api/admin/roles/1", "ler", "papeis"],
  ["POST", "/api/admin/roles", "gerir", "papeis"],
  ["PATCH", "/api/admin/roles/1", "gerir", "papeis"],
  ["DELETE", "/api/admin/roles/1", "gerir", "papeis"],
  ["POST", "/api/admin/roles/1/clonar", "gerir", "papeis"],
];

describe("RBAC das rotas administrativas (401/403/2xx)", () => {
  beforeEach(async () => {
    await seedUsuario(h, A, "sem@acme.com", { grants: ["app.acessar"] });
    await seedUsuario(h, A, "leitor@acme.com", { grants: ["usuarios.ler", "papeis.ler", "auditoria.ler"] });
    await seedUsuario(h, A, "gerente@acme.com", { grants: ["usuarios.gerir", "papeis.gerir", "app.acessar"] }); // gerir implica ler; app.acessar: pode agir sobre "sem"
  });

  it("sem sessão => 401 em todas", async () => {
    const anon = new Browser(app);
    for (const [m, p] of ROTAS) expect((await anon.request(m, p, m === "GET" ? undefined : {})).status, `${m} ${p}`).toBe(401);
    expect((await anon.get("/api/admin/permissoes")).status).toBe(401);
    expect((await anon.get("/api/admin/auditoria")).status).toBe(401);
  });

  it("sem a permissão => 403 em todas (usuário comum)", async () => {
    const br = await sessao("acme", "sem@acme.com");
    for (const [m, p] of ROTAS) expect((await br.request(m, p, m === "GET" ? undefined : {})).status, `${m} ${p}`).toBe(403);
    expect((await br.get("/api/admin/permissoes")).status).toBe(403);
    expect((await br.get("/api/admin/auditoria")).status).toBe(403);
  });

  it("apenas .ler: GET passa (2xx/404 do recurso), escrita => 403", async () => {
    const br = await sessao("acme", "leitor@acme.com");
    for (const [m, p, nivel] of ROTAS) {
      const s = (await br.request(m, p, m === "GET" ? undefined : {})).status;
      if (nivel === "gerir") expect(s, `${m} ${p}`).toBe(403);
      else expect([200, 404], `${m} ${p}`).toContain(s);
    }
    expect((await br.get("/api/admin/permissoes")).status).toBe(200);
    expect((await br.get("/api/admin/auditoria")).status).toBe(200);
  });

  it(".gerir implica .ler e libera as escritas (400/404/409/422 do negócio, nunca 401/403)", async () => {
    const br = await sessao("acme", "gerente@acme.com");
    for (const [m, p] of ROTAS) expect([401, 403], `${m} ${p}`).not.toContain((await br.request(m, p, m === "GET" ? undefined : {})).status);
    expect((await br.get("/api/admin/auditoria")).status).toBe(403); // sem auditoria.ler
  });

  it("id inválido => 400", async () => {
    const br = await sessao("acme", "gerente@acme.com");
    expect((await br.get("/api/admin/usuarios/abc")).status).toBe(400);
    expect((await br.get("/api/admin/roles/0")).status).toBe(400);
  });
});

describe("usuários via HTTP", () => {
  let adm: Browser;
  beforeEach(async () => {
    await seedUsuario(h, A, "adm@acme.com", { isEmpresaAdmin: true });
    adm = await sessao("acme", "adm@acme.com");
  });

  it("CRUD completo: cria (201, empresa vem do token), lista, edita, desativa, ativa, desbloqueia, redefine senha", async () => {
    const criado = await adm.post("/api/admin/usuarios", { nome: "Carlos", email: "Carlos@Acme.com", senhaInicial: "senha-inicial-1", empresaId: B });
    expect(criado.status).toBe(201);
    const u = await body(criado);
    expect(u).toMatchObject({ empresaId: A, email: "carlos@acme.com", mustChangePassword: true });
    expect(JSON.stringify(u)).not.toMatch(/senha|hash/i);

    const lista = await body(await adm.get("/api/admin/usuarios?busca=carl&pageSize=10"));
    expect(lista).toMatchObject({ total: 1, page: 1, pageSize: 10 });
    expect((await adm.get(`/api/admin/usuarios/${u.id}`)).status).toBe(200);
    expect(await body(await adm.patch(`/api/admin/usuarios/${u.id}`, { nome: "Carlos S." }))).toMatchObject({ nome: "Carlos S." });
    expect(await body(await adm.post(`/api/admin/usuarios/${u.id}/desativar`))).toMatchObject({ isActive: false });
    expect(await body(await adm.post(`/api/admin/usuarios/${u.id}/ativar`))).toMatchObject({ isActive: true });
    expect((await adm.post(`/api/admin/usuarios/${u.id}/desbloquear`)).status).toBe(200);
    expect((await adm.post(`/api/admin/usuarios/${u.id}/redefinir-senha`, { novaSenha: "nova-senha-123" })).status).toBe(200);
    expect((await adm.post("/api/admin/usuarios", { nome: "Carlos", email: "carlos@acme.com", senhaInicial: "senha-inicial-1" })).status).toBe(409);
    expect((await adm.post("/api/admin/usuarios", { nome: "X" })).status).toBe(400);
    expect((await adm.post("/api/admin/usuarios", { nome: "Dedo", email: "dedo@acme.com", senhaInicial: "curta" })).status).toBe(422);
  });

  it("ESCALONAMENTO via HTTP: gestor não concede acima do seu nível (403/422) e nada é gravado", async () => {
    await seedUsuario(h, A, "gestor@acme.com", { grants: ["usuarios.gerir", "app.acessar"] });
    const ges = await sessao("acme", "gestor@acme.com");
    const antes = h.store.users.size;
    const r1 = await ges.post("/api/admin/usuarios", { nome: "Novo", email: "novo@acme.com", senhaInicial: "senha-inicial-1", grants: ["captacao.doadores.gerir"] });
    expect(r1.status).toBe(403);
    expect((await body(r1)).code).toBe("PRIVILEGE_ESCALATION");
    const r2 = await ges.post("/api/admin/usuarios", { nome: "Novo", email: "novo@acme.com", senhaInicial: "senha-inicial-1", grants: ["xpto.inexistente"] });
    expect(r2.status).toBe(422);
    const r3 = await ges.post("/api/admin/usuarios", { nome: "Novo", email: "novo@acme.com", senhaInicial: "senha-inicial-1", isEmpresaAdmin: true });
    expect(r3.status).toBe(403);
    const r4 = await ges.post("/api/admin/usuarios", { nome: "Novo", email: "novo@acme.com", senhaInicial: "senha-inicial-1", grants: ["plataforma.empresas.gerir"] });
    expect(r4.status).toBe(403);
    expect(h.store.users.size).toBe(antes);
  });

  it("autodesativação e auto-edição de acesso => 409; gestor não mexe em administrador (403)", async () => {
    const admId = (await h.uow.repos.usuarios.findByEmailGlobal("adm@acme.com"))!.id;
    expect((await body(await adm.post(`/api/admin/usuarios/${admId}/desativar`))).code).toBe("SELF_DEACTIVATION");
    expect((await body(await adm.patch(`/api/admin/usuarios/${admId}`, { isEmpresaAdmin: false }))).code).toBe("SELF_MODIFICATION");
    await seedUsuario(h, A, "gestor@acme.com", { grants: ["usuarios.gerir"] });
    const ges = await sessao("acme", "gestor@acme.com");
    expect((await body(await ges.post(`/api/admin/usuarios/${admId}/desativar`))).code).toBe("ADMIN_ONLY");
    expect(h.store.users.get(admId)!.isActive).toBe(true);
  });

  it("ISOLAMENTO: empresa A não vê nem edita usuário da empresa B (404), nem pelo corpo", async () => {
    const ub = await seedUsuario(h, B, "alvo@beta.com");
    const lista = await body(await adm.get("/api/admin/usuarios"));
    expect(lista.items.map((u: any) => u.email)).not.toContain("alvo@beta.com");
    for (const [m, p, payload] of [
      ["GET", `/api/admin/usuarios/${ub.id}`, undefined],
      ["PATCH", `/api/admin/usuarios/${ub.id}`, { nome: "Hack" }],
      ["POST", `/api/admin/usuarios/${ub.id}/desativar`, {}],
      ["POST", `/api/admin/usuarios/${ub.id}/ativar`, {}],
      ["POST", `/api/admin/usuarios/${ub.id}/desbloquear`, {}],
      ["POST", `/api/admin/usuarios/${ub.id}/redefinir-senha`, { novaSenha: "nova-senha-123" }],
    ] as const) {
      expect((await adm.request(m, p, payload)).status, `${m} ${p}`).toBe(404);
    }
    expect(h.store.users.get(ub.id)).toMatchObject({ nome: "alvo", isActive: true, passwordHash: `fake$${SENHA}` });
  });

  it("desativar encerra a sessão do alvo imediatamente", async () => {
    const alvo = await seedUsuario(h, A, "alvo@acme.com", { grants: ["app.acessar"] });
    const br = await sessao("acme", "alvo@acme.com");
    expect((await br.get("/api/negocio")).status).toBe(200);
    expect((await adm.post(`/api/admin/usuarios/${alvo.id}/desativar`)).status).toBe(200);
    expect((await br.get("/api/negocio")).status).toBe(401);
    expect((await br.post("/api/auth/refresh")).status).toBe(401);
  });

  it("mudança de papel/permissão do alvo reflete no /me após renovar a sessão", async () => {
    const alvo = await seedUsuario(h, A, "alvo@acme.com", { grants: ["app.acessar"] });
    const br = await sessao("acme", "alvo@acme.com");
    expect((await body(await br.get("/api/auth/me"))).permissoes).toEqual(["app.acessar"]);
    await adm.patch(`/api/admin/usuarios/${alvo.id}`, { grants: ["app.acessar", "analytics.ler"] });
    expect((await br.get("/api/auth/me")).status).toBe(401); // ver mudou: renova
    expect((await br.post("/api/auth/refresh")).status).toBe(200);
    expect((await body(await br.get("/api/auth/me"))).permissoes).toEqual(["analytics.ler", "app.acessar"]);
  });
});

describe("papéis, catálogo e auditoria via HTTP", () => {
  let adm: Browser;
  beforeEach(async () => {
    await seedUsuario(h, A, "adm@acme.com", { isEmpresaAdmin: true });
    adm = await sessao("acme", "adm@acme.com");
  });

  it("CRUD de papéis com permissões granulares + clonar; em uso => 409", async () => {
    expect((await body(await adm.get("/api/admin/roles"))).items).toEqual([]); // sem papéis semente
    const r = await adm.post("/api/admin/roles", { nome: "Recepção", permissoes: ["app.acessar", "cadastros.salas.escrever"] });
    expect(r.status).toBe(201);
    const role = await body(r);
    expect(role.permissoes).toEqual(["app.acessar", "cadastros.salas.escrever"]);
    expect(await body(await adm.patch(`/api/admin/roles/${role.id}`, { permissoes: ["app.acessar"] }))).toMatchObject({ permissoes: ["app.acessar"] });
    const clone = await adm.post(`/api/admin/roles/${role.id}/clonar`, {});
    expect(clone.status).toBe(201);
    expect((await body(clone)).nome).toBe("Recepção (cópia)");
    expect((await adm.post(`/api/admin/roles/${role.id}/clonar`)).status).toBe(409);
    const u = await seedUsuario(h, A, "op@acme.com", { roleIds: [role.id] });
    expect((await body(await adm.delete(`/api/admin/roles/${role.id}`))).code).toBe("ROLE_IN_USE");
    await h.uow.repos.usuarios.replaceRoles(A, u.id, [], null);
    expect((await adm.delete(`/api/admin/roles/${role.id}`)).status).toBe(200);
    expect((await adm.get(`/api/admin/roles/${role.id}`)).status).toBe(404);
    expect((await adm.post("/api/admin/roles", { nome: "x" })).status).toBe(400);
  });

  it("ESCALONAMENTO: papéis — desconhecida 422, platformOnly 403, acima do nível 403; nada gravado", async () => {
    await seedUsuario(h, A, "ges@acme.com", { grants: ["papeis.gerir", "app.acessar"] });
    const ges = await sessao("acme", "ges@acme.com");
    expect((await ges.post("/api/admin/roles", { nome: "Forte", permissoes: ["captacao.doadores.gerir"] })).status).toBe(403);
    expect((await ges.post("/api/admin/roles", { nome: "Forte", permissoes: ["x.y"] })).status).toBe(422);
    expect((await adm.post("/api/admin/roles", { nome: "Forte", permissoes: ["plataforma.empresas.gerir"] })).status).toBe(403);
    expect(h.store.roles.size).toBe(0);
    expect((await ges.post("/api/admin/roles", { nome: "Ok", permissoes: ["app.acessar"] })).status).toBe(201);
  });

  it("ISOLAMENTO: papéis de B são 404 para A e não aparecem na lista", async () => {
    const roleB = await h.uow.repos.roles.create(B, { nome: "B", descricao: null, permissoes: ["app.acessar"] });
    expect((await body(await adm.get("/api/admin/roles"))).items).toEqual([]);
    for (const [m, p] of [["GET", `/api/admin/roles/${roleB.id}`], ["PATCH", `/api/admin/roles/${roleB.id}`], ["DELETE", `/api/admin/roles/${roleB.id}`], ["POST", `/api/admin/roles/${roleB.id}/clonar`]] as const) {
      expect((await adm.request(m, p, m === "GET" || m === "DELETE" ? undefined : {})).status, `${m} ${p}`).toBe(404);
    }
    // usuário de A não pode receber papel de B
    const alvo = await seedUsuario(h, A, "alvo@acme.com");
    expect((await adm.patch(`/api/admin/usuarios/${alvo.id}`, { roleIds: [roleB.id] })).status).toBe(422);
  });

  it("catálogo agrupado por módulo, sem platformOnly, com 'concedivel'", async () => {
    const r = await body(await adm.get("/api/admin/permissoes"));
    expect(r.modulos.map((m: any) => m.modulo)).toEqual(["captacao", "chamada", "identidade"]);
    const flat = r.modulos.flatMap((m: any) => m.permissoes);
    expect(flat.find((p: any) => p.key === "plataforma.empresas.gerir")).toBeUndefined();
    expect(flat.every((p: any) => p.concedivel === true)).toBe(true); // admin: tudo dentro do teto
    await seedUsuario(h, A, "ges@acme.com", { grants: ["papeis.gerir"] });
    const ges = await sessao("acme", "ges@acme.com");
    const g = (await body(await ges.get("/api/admin/permissoes"))).modulos.flatMap((m: any) => m.permissoes);
    expect(g.find((p: any) => p.key === "papeis.gerir").concedivel).toBe(true);
    expect(g.find((p: any) => p.key === "captacao.doadores.gerir").concedivel).toBe(false);
  });

  it("auditoria: da própria empresa, paginada, com filtro; mudanças de permissão e desbloqueio estão registradas", async () => {
    await seedUsuario(h, A, "aud@acme.com", { grants: ["auditoria.ler"] });
    const alvo = await seedUsuario(h, A, "alvo@acme.com");
    await adm.patch(`/api/admin/usuarios/${alvo.id}`, { grants: ["analytics.ler"] });
    await adm.post(`/api/admin/usuarios/${alvo.id}/desbloquear`);
    await adm.post("/api/admin/roles", { nome: "Auditado", permissoes: [] });
    await h.uow.repos.auditoria.record({ empresaId: B, event: "login.ok" });
    const aud = await sessao("acme", "aud@acme.com");
    const r = await body(await aud.get("/api/admin/auditoria?pageSize=100"));
    const eventos = r.items.map((i: any) => i.event);
    expect(eventos).toEqual(expect.arrayContaining(["user.permissions_changed", "user.unlocked", "role.created", "login.ok"]));
    expect(r.items.every((i: any) => i.empresaId === A)).toBe(true);
    expect(JSON.stringify(r)).not.toMatch(/passwordHash|token/i);
    const f = await body(await aud.get("/api/admin/auditoria?event=user.unlocked"));
    expect(f.total).toBe(1);
  });
});

describe("super-admin não acessa as rotas administrativas da empresa", () => {
  it("403 em todas as rotas /api/admin/{usuarios,roles,permissoes,auditoria}", async () => {
    await seedSuperAdmin(h);
    const sa = new Browser(app);
    await sa.loginPlataforma("root@plataforma.com", "super-senha-123");
    for (const [m, p] of ROTAS) expect((await sa.request(m, p, m === "GET" ? undefined : {})).status, `${m} ${p}`).toBe(403);
    expect((await sa.get("/api/admin/permissoes")).status).toBe(403);
    expect((await sa.get("/api/admin/auditoria")).status).toBe(403);
  });
});
