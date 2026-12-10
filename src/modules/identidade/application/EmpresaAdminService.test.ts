import { beforeEach, describe, expect, it, vi } from "vitest";
import { EmpresaAdminService } from "./EmpresaAdminService.ts";
import { FakeHasher, testCatalog } from "../../../test/identidadeFakes.ts";
import { createHarness, seedEmpresa, seedUsuario, type Harness } from "../../../test/identidadeFakes.ts";
import { registerEmpresaLifecycle, resetEmpresaLifecycle } from "../../../platform/billing/empresaLifecycle.ts";
import { AUTH_AUDIT } from "../domain/auditEvents.ts";

let h: Harness;
const svc = () => h.identidade.services.empresas;
const input = (over: Record<string, unknown> = {}) => ({
  nome: "Hemo Norte", slug: "hemo-norte", permissoesTeto: ["app.acessar", "usuarios.gerir"],
  admin: { nome: "Admin Norte", email: "admin@norte.com", senhaInicial: "senha-inicial-1" }, ...over,
});

beforeEach(() => {
  h = createHarness();
});

describe("EmpresaAdminService: hook de empresa criada", () => {
  const build = (hook: (id: number) => Promise<void>) => new EmpresaAdminService(h.uow, new FakeHasher(), testCatalog, h.identidade.caches, h.clock, hook);

  it("avisa DEPOIS do commit com o id da nova empresa; validação que falha não avisa", async () => {
    const hook = vi.fn().mockResolvedValue(undefined);
    const r = await build(hook).criar(1, input());
    expect(hook).toHaveBeenCalledWith(r.empresa.id);
    await expect(build(hook).criar(1, input({ slug: "x" }))).rejects.toBeTruthy();
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it("a composição liga o hook da platform (conta de cobrança nasce com a empresa)", async () => {
    const onEmpresaCreated = vi.fn().mockResolvedValue(undefined);
    registerEmpresaLifecycle({ onEmpresaCreated });
    try {
      const r = await svc().criar(1, input());
      expect(onEmpresaCreated).toHaveBeenCalledWith(r.empresa.id);
    } finally {
      resetEmpresaLifecycle();
    }
  });
});

describe("EmpresaAdminService", () => {
  it("cria empresa + primeiro admin (troca de senha obrigatória) + teto, e audita", async () => {
    const r = await svc().criar(9, input());
    expect(r.empresa).toMatchObject({ slug: "hemo-norte", isActive: true, permissoesTeto: ["app.acessar", "usuarios.gerir"] });
    expect(r.admin).toMatchObject({ empresaId: r.empresa.id, isEmpresaAdmin: true, mustChangePassword: true, email: "admin@norte.com" });
    expect(h.store.auditEvents(AUTH_AUDIT.EMPRESA_CREATED)[0]).toMatchObject({ actorUserId: 9, empresaId: r.empresa.id });
    // o primeiro admin entra por slug + e-mail + senha e vê usuarios.gerir (implica usuarios.ler)
    const login = await h.identidade.services.login.login({ scope: { kind: "unificado", slug: "hemo-norte" }, email: "admin@norte.com", senha: "senha-inicial-1", ipHash: null, userAgent: null });
    expect(login.me.permissoes).toEqual(["app.acessar", "usuarios.gerir", "usuarios.ler"]);
    expect(login.me.usuario.mustChangePassword).toBe(true);
  });

  it("valida slug, nome, e-mail/senha do admin e teto (422 para desconhecida/platformOnly); slug repetido => 409", async () => {
    await expect(svc().criar(1, input({ slug: "x" }))).rejects.toMatchObject({ kind: "validation" });
    await expect(svc().criar(1, input({ nome: "a" }))).rejects.toMatchObject({ kind: "validation" });
    await expect(svc().criar(1, input({ admin: { nome: "Ad", email: "x", senhaInicial: "senha-inicial-1" } }))).rejects.toMatchObject({ kind: "validation" });
    await expect(svc().criar(1, input({ admin: { nome: "Ad", email: "a@b.co", senhaInicial: "curta" } }))).rejects.toMatchObject({ code: "WEAK_PASSWORD" });
    await expect(svc().criar(1, input({ permissoesTeto: ["x.y"] }))).rejects.toMatchObject({ kind: "invalid", code: "INVALID_CEILING" });
    await expect(svc().criar(1, input({ permissoesTeto: ["plataforma.empresas.gerir"] }))).rejects.toMatchObject({ code: "INVALID_CEILING" });
    expect(h.store.empresas.size).toBe(0);
    await svc().criar(1, input());
    await expect(svc().criar(1, input({ admin: { nome: "Ad", email: "b@b.co", senhaInicial: "senha-inicial-1" } }))).rejects.toMatchObject({ kind: "conflict", code: "SLUG_IN_USE" });
  });

  it("CNPJ: aceita máscara (grava só dígitos), vazio => null, inválido => 422 VALIDATION, duplicado => 409 CNPJ_IN_USE", async () => {
    const r = await svc().criar(1, input({ cnpj: "94.005.318/0001-09" }));
    expect(r.empresa.cnpj).toBe("94005318000109");
    await expect(svc().criar(1, input({ slug: "outra", cnpj: "94005318000109", admin: { nome: "Ad", email: "b@b.co", senhaInicial: "senha-inicial-1" } }))).rejects.toMatchObject({ kind: "conflict", code: "CNPJ_IN_USE" });
    for (const ruim of ["123", "94.005.318/0001-10", "00000000000000", "abcdefghijklmn", "940053180001099"]) {
      await expect(svc().criar(1, input({ slug: "ruim", cnpj: ruim }))).rejects.toMatchObject({ kind: "invalid", code: "VALIDATION", message: "CNPJ inválido: informe 14 dígitos" });
    }
    expect((await svc().criar(1, input({ slug: "sem-a", cnpj: "  ", admin: { nome: "Ad", email: "d@d.co", senhaInicial: "senha-inicial-1" } }))).empresa.cnpj).toBeNull();
    expect((await svc().criar(1, input({ slug: "sem-b", cnpj: undefined, admin: { nome: "Ad", email: "c@c.co", senhaInicial: "senha-inicial-1" } }))).empresa.cnpj).toBeNull();
    const a = await seedEmpresa(h, "emp-x");
    await expect(svc().atualizar(1, a.id, { cnpj: "12" })).rejects.toMatchObject({ code: "VALIDATION", kind: "invalid" });
    await expect(svc().atualizar(1, a.id, { cnpj: "94.005.318/0001-09" })).rejects.toMatchObject({ code: "CNPJ_IN_USE" });
    expect(await svc().atualizar(1, a.id, { cnpj: "11.222.333/0001-81" })).toMatchObject({ cnpj: "11222333000181" });
    expect(await svc().atualizar(1, a.id, { cnpj: "" })).toMatchObject({ cnpj: null });
    expect(await svc().atualizar(1, a.id, { cnpj: null })).toMatchObject({ cnpj: null });
  });

  it("e-mail do primeiro admin já usado em OUTRA empresa => 409 EMAIL_IN_USE (a transação real reverte a empresa: coberto no pg test)", async () => {
    await svc().criar(1, input());
    await expect(svc().criar(1, input({ slug: "outra-emp", cnpj: undefined }))).rejects.toMatchObject({ kind: "conflict", code: "EMAIL_IN_USE", message: "Este e-mail já está em uso" });
  });

  it("slug reservado (CHECK do banco) => validação, não 500", async () => {
    for (const s of ["api", "admin", "Plataforma", "login"]) await expect(svc().criar(1, input({ slug: s }))).rejects.toMatchObject({ kind: "validation" });
  });

  it("listar / obter / 404", async () => {
    const { empresa } = await svc().criar(1, input());
    expect((await svc().listar()).map((e) => e.id)).toEqual([empresa.id]);
    expect(await svc().obter(empresa.id)).toMatchObject({ slug: "hemo-norte" });
    await expect(svc().obter(999)).rejects.toMatchObject({ kind: "not_found" });
  });

  it("definir teto: incrementa a versão de todos os usuários da empresa (só dela) e audita o diff", async () => {
    const a = await seedEmpresa(h, "a");
    const b = await seedEmpresa(h, "b");
    const ua = await seedUsuario(h, a.id, "u@a.com");
    const ub = await seedUsuario(h, b.id, "u@b.com");
    const r = await svc().definirTeto(1, a.id, ["app.acessar"]);
    expect(r.permissoesTeto).toEqual(["app.acessar"]);
    expect(h.store.users.get(ua.id)!.permissionsVersion).toBe(1);
    expect(h.store.users.get(ub.id)!.permissionsVersion).toBe(0);
    expect(h.store.auditEvents(AUTH_AUDIT.EMPRESA_CEILING_CHANGED)[0].details).toMatchObject({ removed: expect.arrayContaining(["analytics.ler"]) });
    await expect(svc().definirTeto(1, a.id, ["inexistente.x"])).rejects.toMatchObject({ code: "INVALID_CEILING" });
    await expect(svc().definirTeto(1, 999, [])).rejects.toMatchObject({ kind: "not_found" });
  });

  it("teto menor reduz as permissões efetivas do usuário", async () => {
    const a = await seedEmpresa(h, "a");
    const u = await seedUsuario(h, a.id, "adm@a.com", { isEmpresaAdmin: true });
    expect((await h.identidade.services.me.obter(u.id, a.id)).permissoes.length).toBeGreaterThan(5);
    await svc().definirTeto(1, a.id, ["app.acessar"]);
    expect((await h.identidade.services.me.obter(u.id, a.id)).permissoes).toEqual(["app.acessar"]);
  });

  it("atualizar: nome/cnpj; desativar revoga as sessões e zera as permissões; 404", async () => {
    const a = await seedEmpresa(h, "emp-a");
    const u = await seedUsuario(h, a.id, "u@a.com");
    const login = await h.identidade.services.login.login({ scope: { kind: "unificado", slug: "emp-a" }, email: "u@a.com", senha: "senha-correta-123", ipHash: null, userAgent: null });
    expect(await svc().atualizar(1, a.id, { nome: "Novo Nome", cnpj: " 94.005.318/0001-09 " })).toMatchObject({ nome: "Novo Nome", cnpj: "94005318000109" });
    await svc().atualizar(1, a.id, { isActive: false });
    expect([...h.store.tokens.values()].every((t) => t.revokedAt !== null)).toBe(true);
    expect(h.store.users.get(u.id)!.permissionsVersion).toBe(1);
    await expect(h.identidade.services.refresh.refresh(login.tokens.refreshToken, { ipHash: null, userAgent: null })).rejects.toMatchObject({ code: "INVALID_SESSION" });
    await expect(h.identidade.services.login.login({ scope: { kind: "unificado", slug: "emp-a" }, email: "u@a.com", senha: "senha-correta-123", ipHash: null, userAgent: null })).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
    expect((await h.identidade.services.me.montar(h.store.toUsuario(h.store.users.get(u.id)!))).permissoes).toEqual([]);
    await expect(svc().atualizar(1, 999, { nome: "xx" })).rejects.toMatchObject({ kind: "not_found" });
  });
});
