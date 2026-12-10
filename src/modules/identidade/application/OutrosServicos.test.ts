import { beforeEach, describe, expect, it } from "vitest";
import { registerEntitlementPort, resetEntitlementPort } from "../../../platform/billing/entitlements.ts";
import { createHarness, seedEmpresa, seedSuperAdmin, seedUsuario, TEST_CATALOG, testCatalog, type Harness } from "../../../test/identidadeFakes.ts";
import { PermissaoEfetivaService } from "./PermissaoEfetivaService.ts";
import { SuperAdminSeedService } from "./SuperAdminSeedService.ts";

let h: Harness;
beforeEach(() => {
  h = createHarness();
});

describe("PermissaoCatalogService", () => {
  it("sincroniza o catálogo registrado com a tabela permissions", async () => {
    expect(await h.identidade.services.catalogo.sincronizar()).toBe(TEST_CATALOG.length);
    expect(h.store.syncedPermissions).toEqual(TEST_CATALOG);
  });

  it("lista agrupada por módulo (ordenada), com 'implica'; platformOnly só para o super-admin", () => {
    const tenant = h.identidade.services.catalogo.listar({ incluirPlatformOnly: false });
    expect(tenant.map((m) => m.modulo)).toEqual(["captacao", "chamada", "identidade"]);
    const flat = tenant.flatMap((m) => m.permissoes);
    expect(flat.find((p) => p.key === "plataforma.empresas.gerir")).toBeUndefined();
    expect(flat.find((p) => p.key === "captacao.agendas.gerir")!.implica).toEqual(["captacao.atendimento"]);
    expect(flat.find((p) => p.key === "usuarios.gerir")!.implica).toEqual(["usuarios.ler"]);
    expect(flat.every((p) => p.concedivel === undefined)).toBe(true);
    const plat = h.identidade.services.catalogo.listar({ incluirPlatformOnly: true }).flatMap((m) => m.permissoes);
    expect(plat.find((p) => p.key === "plataforma.empresas.gerir")).toMatchObject({ platformOnly: true });
  });

  it("marca como concedível só o que o ator possui (nunca platformOnly)", () => {
    const r = h.identidade.services.catalogo.listar({ incluirPlatformOnly: true, concedivel: new Set(["app.acessar", "plataforma.empresas.gerir"]) }).flatMap((m) => m.permissoes);
    expect(r.find((p) => p.key === "app.acessar")!.concedivel).toBe(true);
    expect(r.find((p) => p.key === "analytics.ler")!.concedivel).toBe(false);
    expect(r.find((p) => p.key === "plataforma.empresas.gerir")!.concedivel).toBe(false);
  });
});

describe("PermissaoEfetivaService / MeService", () => {
  it("papéis ∪ grants − denies ∩ teto; empresa inativa => nada; super-admin só plataforma", async () => {
    const e = await seedEmpresa(h, "a", ["app.acessar", "cadastros.salas.escrever", "analytics.ler"]);
    const role = await h.uow.repos.roles.create(e.id, { nome: "R", descricao: null, permissoes: ["cadastros.salas.escrever", "usuarios.gerir"] });
    const u = await seedUsuario(h, e.id, "u@a.com", { roleIds: [role.id], grants: ["analytics.ler"] });
    const me = await h.identidade.services.me.obter(u.id, e.id);
    expect(me.permissoes).toEqual(["analytics.ler", "cadastros.salas.escrever", "cadastros.salas.ler"]); // usuarios.gerir fora do teto
    expect(me.empresa).toMatchObject({ slug: "a" });
    await h.uow.repos.empresas.update(e.id, { isActive: false });
    expect((await h.identidade.services.me.obter(u.id, e.id)).permissoes).toEqual([]);
    const sa = await seedSuperAdmin(h);
    expect(await h.identidade.services.me.obter(sa.id, null)).toMatchObject({ empresa: null, permissoes: ["plataforma.empresas.gerir"] });
  });

  it("super-admin recebe TODAS as chaves platformOnly do catálogo (de qualquer módulo); usuário de empresa nunca", async () => {
    const catalog = { list: () => [...TEST_CATALOG, { key: "plataforma.cobranca.gerir", descricao: "Cobrança", module: "cobranca", platformOnly: true }, { key: "assinatura.ler", descricao: "Assinatura", module: "cobranca" }] };
    const svc = new PermissaoEfetivaService(h.uow, catalog);
    const sa = await seedSuperAdmin(h);
    const root = (await h.uow.repos.usuarios.findById(null, sa.id))!;
    expect([...(await svc.calcular(root))].sort()).toEqual(["plataforma.cobranca.gerir", "plataforma.empresas.gerir"]);
    const e = await seedEmpresa(h, "a", ["app.acessar", "assinatura.ler", "plataforma.cobranca.gerir"]);
    const u = await seedUsuario(h, e.id, "u@a.com", { isEmpresaAdmin: true });
    const adm = (await h.uow.repos.usuarios.findById(e.id, u.id))!;
    const efetivas = await svc.calcular(adm);
    expect(efetivas.has("plataforma.cobranca.gerir")).toBe(false);
    expect(efetivas.has("assinatura.ler")).toBe(true);
  });

  it("permissões efetivas ∩ entitlements da empresa (padrão: tudo; Núcleo vem em keys); super-admin não é cortado", async () => {
    const e = await seedEmpresa(h, "a");
    const u = await seedUsuario(h, e.id, "u@a.com", { grants: ["app.acessar", "analytics.ler", "usuarios.ler"] });
    const usuario = (await h.uow.repos.usuarios.findById(e.id, u.id))!;
    const svc = new PermissaoEfetivaService(h.uow, testCatalog);
    expect([...(await svc.calcular(usuario))].sort()).toEqual(["analytics.ler", "app.acessar", "usuarios.ler"]);
    registerEntitlementPort({ forEmpresa: async () => ({ all: false, version: 1, keys: new Set(["app.acessar", "usuarios.ler"]) }) });
    try {
      expect([...(await svc.calcular(usuario))].sort()).toEqual(["app.acessar", "usuarios.ler"]);
      const sa = (await h.uow.repos.usuarios.findById(null, (await seedSuperAdmin(h)).id))!;
      expect([...(await svc.calcular(sa))]).toEqual(["plataforma.empresas.gerir"]);
    } finally {
      resetEntitlementPort();
    }
  });

  it("me de usuário inexistente/inativo/de outra empresa => 401", async () => {
    const a = await seedEmpresa(h, "a");
    const b = await seedEmpresa(h, "b");
    const u = await seedUsuario(h, a.id, "u@a.com");
    await expect(h.identidade.services.me.obter(999, a.id)).rejects.toMatchObject({ kind: "unauthenticated" });
    await expect(h.identidade.services.me.obter(u.id, b.id)).rejects.toMatchObject({ kind: "unauthenticated" });
    await h.uow.repos.usuarios.update(a.id, u.id, { isActive: false });
    await expect(h.identidade.services.me.obter(u.id, a.id)).rejects.toMatchObject({ kind: "unauthenticated" });
  });
});

describe("AtorResolver", () => {
  it("isEmpresaAdmin vem do banco; super-admin nunca é admin de empresa", async () => {
    const e = await seedEmpresa(h, "a");
    const adm = await seedUsuario(h, e.id, "adm@a.com", { isEmpresaAdmin: true });
    const r = h.identidade.services.atores;
    expect(await r.resolver({ userId: adm.id, empresaId: e.id, isSuperAdmin: false, permissions: new Set() })).toMatchObject({ isEmpresaAdmin: true });
    expect(await r.resolver({ userId: adm.id, empresaId: e.id, isSuperAdmin: true, permissions: new Set() })).toMatchObject({ isEmpresaAdmin: false, isSuperAdmin: true });
    expect(await r.resolver({ userId: null, empresaId: e.id, isSuperAdmin: false, permissions: new Set(["x"]) })).toMatchObject({ userId: null, isEmpresaAdmin: false });
  });
});

describe("AuditoriaService", () => {
  it("lista a auditoria só da empresa, mais recente primeiro, com filtro de evento", async () => {
    const a = await seedEmpresa(h, "a");
    const b = await seedEmpresa(h, "b");
    await h.uow.repos.auditoria.record({ empresaId: a.id, event: "login.ok" });
    await h.uow.repos.auditoria.record({ empresaId: a.id, event: "logout" });
    await h.uow.repos.auditoria.record({ empresaId: b.id, event: "login.ok" });
    const todos = await h.identidade.services.auditoria.listar(a.id, { page: 1, pageSize: 10 });
    expect(todos.total).toBe(2);
    expect(todos.items.map((x) => x.event)).toEqual(["logout", "login.ok"]);
    expect((await h.identidade.services.auditoria.listar(a.id, { page: 1, pageSize: 10, event: "login.ok" })).total).toBe(1);
  });
});

describe("SuperAdminSeedService", () => {
  const seed = () => new SuperAdminSeedService(h.uow, h.hasher, h.clock);

  it("cria o super-admin sem empresa, com troca obrigatória; é idempotente", async () => {
    expect(await seed().seed({ email: "Root@Plat.com", password: "senha-super-1" })).toBe("criado");
    const u = [...h.store.users.values()][0];
    expect(u).toMatchObject({ empresaId: null, isSuperAdmin: true, email: "root@plat.com", mustChangePassword: true, passwordHash: "fake$senha-super-1" });
    expect(await seed().seed({ email: "root@plat.com", password: "outra-senha-99" })).toBe("existente");
    expect(h.store.users.size).toBe(1);
    expect(u.passwordHash).toBe("fake$senha-super-1");
  });

  it("redefine a senha só com resetPassword (revoga sessões)", async () => {
    await seed().seed({ email: "root@plat.com", password: "senha-super-1" });
    expect(await seed().seed({ email: "root@plat.com", password: "senha-nova-123", resetPassword: true })).toBe("senha_redefinida");
    expect([...h.store.users.values()][0]).toMatchObject({ passwordHash: "fake$senha-nova-123", permissionsVersion: 1 });
  });

  it("desbloqueia o super-admin (CLI) sem tocar na senha, com auditoria na trilha da plataforma", async () => {
    await seed().seed({ email: "root@plat.com", password: "senha-super-1" });
    const u = [...h.store.users.values()][0];
    u.failedAttempts = 7;
    u.lockedUntil = new Date(h.clock.now().getTime() + 3_600_000);
    expect(await seed().desbloquear("ROOT@plat.com")).toBe("desbloqueado");
    expect(u).toMatchObject({ failedAttempts: 0, lockedUntil: null, passwordHash: "fake$senha-super-1" });
    expect(h.store.auditEvents("user.unlocked").at(-1)).toMatchObject({ empresaId: null, targetUserId: u.id, details: { origem: "cli" } });
    expect((await h.identidade.services.auditoria.listar(null, { page: 1, pageSize: 10, event: "user.unlocked" })).total).toBe(1);
    await expect(seed().desbloquear("outro@plat.com")).rejects.toMatchObject({ kind: "not_found" });
    await expect(seed().desbloquear(undefined)).rejects.toMatchObject({ kind: "validation" });
  });

  it("exige e-mail válido e senha ≥ 10 (nunca senha padrão)", async () => {
    await expect(seed().seed({ email: undefined, password: "senha-super-1" })).rejects.toMatchObject({ kind: "validation" });
    await expect(seed().seed({ email: "a@b.co", password: undefined })).rejects.toMatchObject({ code: "WEAK_PASSWORD" });
    await expect(seed().seed({ email: "a@b.co", password: "curta" })).rejects.toMatchObject({ code: "WEAK_PASSWORD" });
    expect(h.store.users.size).toBe(0);
  });
});
