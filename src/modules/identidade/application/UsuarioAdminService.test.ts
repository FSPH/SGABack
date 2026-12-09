import { beforeEach, describe, expect, it } from "vitest";
import { createHarness, seedEmpresa, seedSuperAdmin, seedUsuario, type Harness } from "../../../test/identidadeFakes.ts";
import type { Ator } from "./ator.ts";
import { AUTH_AUDIT } from "../domain/auditEvents.ts";

let h: Harness;
let A: number; // empresa A
let B: number; // empresa B
let admin: Ator;
let gestor: Ator;
let gestorId: number;
let adminId: number;
let roleOperador: number;
let rolePoderoso: number;

const svc = () => h.identidade.services.usuarios;

async function atorDe(id: number, empresaId: number): Promise<Ator> {
  const me = await h.identidade.services.me.obter(id, empresaId);
  return h.identidade.services.atores.resolver({ userId: id, empresaId, isSuperAdmin: false, permissions: new Set(me.permissoes) });
}

const novo = (over: Record<string, unknown> = {}) => ({ nome: "Carlos", email: "carlos@acme.com", senhaInicial: "senha-inicial-1", ...over });
const nUsers = () => h.store.users.size;

beforeEach(async () => {
  h = createHarness();
  A = (await seedEmpresa(h, "acme")).id;
  B = (await seedEmpresa(h, "beta")).id;
  adminId = (await seedUsuario(h, A, "admin@acme.com", { isEmpresaAdmin: true })).id;
  roleOperador = (await h.uow.repos.roles.create(A, { nome: "Operador", descricao: null, permissoes: ["app.acessar", "cadastros.salas.ler"] })).id;
  rolePoderoso = (await h.uow.repos.roles.create(A, { nome: "Poderoso", descricao: null, permissoes: ["usuarios.gerir", "captacao.doadores.gerir", "cadastros.unidades.escrever"] })).id;
  gestorId = (await seedUsuario(h, A, "gestor@acme.com", { grants: ["usuarios.gerir", "app.acessar", "cadastros.salas.ler"] })).id;
  admin = await atorDe(adminId, A);
  gestor = await atorDe(gestorId, A);
});

describe("criar", () => {
  it("cria com troca de senha obrigatória, papéis, overrides e auditoria; senha só como hash", async () => {
    const u = await svc().criar(admin, A, novo({ roleIds: [roleOperador], grants: ["analytics.ler"], denies: ["cadastros.salas.ler"] }));
    expect(u).toMatchObject({ empresaId: A, email: "carlos@acme.com", mustChangePassword: true, isActive: true, isEmpresaAdmin: false, roleIds: [roleOperador], grants: ["analytics.ler"], denies: ["cadastros.salas.ler"] });
    expect(JSON.stringify(u)).not.toContain("senha-inicial-1");
    expect(h.store.users.get(u.id)!.passwordHash).toBe("fake$senha-inicial-1");
    expect(h.store.auditEvents(AUTH_AUDIT.USER_CREATED)).toHaveLength(1);
  });

  it("e-mail duplicado => 409 (global: também em outra empresa, mensagem genérica)", async () => {
    await svc().criar(admin, A, novo());
    await expect(svc().criar(admin, A, novo({ email: "CARLOS@acme.com" }))).rejects.toMatchObject({ kind: "conflict", code: "EMAIL_IN_USE" });
    const adminB = await seedUsuario(h, B, "admin@beta.com", { isEmpresaAdmin: true });
    await expect(svc().criar(await atorDe(adminB.id, B), B, novo())).rejects.toMatchObject({ kind: "conflict", code: "EMAIL_IN_USE", message: "Este e-mail já está em uso" });
    await expect(svc().criar(await atorDe(adminB.id, B), B, novo({ email: "outro@beta.com" }))).resolves.toMatchObject({ empresaId: B });
  });

  it("valida nome, e-mail e senha (política ≥ 10)", async () => {
    await expect(svc().criar(admin, A, novo({ nome: "a" }))).rejects.toMatchObject({ kind: "validation" });
    await expect(svc().criar(admin, A, novo({ email: "x" }))).rejects.toMatchObject({ kind: "validation" });
    await expect(svc().criar(admin, A, novo({ senhaInicial: "curta" }))).rejects.toMatchObject({ kind: "invalid", code: "WEAK_PASSWORD" });
  });

  it("ESCALONAMENTO: gestor não concede papel com permissões que não tem (403) e nada é gravado", async () => {
    const antes = nUsers();
    const audits = h.store.audits.length;
    await expect(svc().criar(gestor, A, novo({ roleIds: [rolePoderoso] }))).rejects.toMatchObject({ kind: "forbidden", code: "PRIVILEGE_ESCALATION" });
    await expect(svc().criar(gestor, A, novo({ grants: ["captacao.doadores.gerir"] }))).rejects.toMatchObject({ kind: "forbidden", code: "PRIVILEGE_ESCALATION" });
    expect(nUsers()).toBe(antes);
    expect(h.store.audits.length).toBe(audits);
    expect(h.store.userRoles).toHaveLength(0);
  });

  it("gestor concede o que tem (papel dentro do seu nível)", async () => {
    await expect(svc().criar(gestor, A, novo({ roleIds: [roleOperador], grants: ["usuarios.gerir"] }))).resolves.toMatchObject({ roleIds: [roleOperador] });
  });

  it("chave fora do catálogo => 422; platformOnly => 403; fora do teto => 403 (nada gravado)", async () => {
    const antes = nUsers();
    await expect(svc().criar(admin, A, novo({ grants: ["nao.existe"] }))).rejects.toMatchObject({ kind: "invalid", code: "UNKNOWN_PERMISSION" });
    await expect(svc().criar(admin, A, novo({ denies: ["nao.existe"] }))).rejects.toMatchObject({ kind: "invalid", code: "UNKNOWN_PERMISSION" });
    await expect(svc().criar(admin, A, novo({ grants: ["plataforma.empresas.gerir"] }))).rejects.toMatchObject({ kind: "forbidden", code: "PLATFORM_ONLY_PERMISSION" });
    await h.uow.repos.empresas.update(A, { permissoesTeto: ["app.acessar"] });
    await expect(svc().criar(admin, A, novo({ grants: ["analytics.ler"] }))).rejects.toMatchObject({ kind: "forbidden", code: "OUTSIDE_CEILING" });
    expect(nUsers()).toBe(antes);
  });

  it("só administrador cria administrador", async () => {
    await expect(svc().criar(gestor, A, novo({ isEmpresaAdmin: true }))).rejects.toMatchObject({ code: "ADMIN_ONLY" });
    await expect(svc().criar(admin, A, novo({ isEmpresaAdmin: true }))).resolves.toMatchObject({ isEmpresaAdmin: true });
  });

  it("papel de OUTRA empresa => 422 UNKNOWN_ROLE", async () => {
    const roleB = (await h.uow.repos.roles.create(B, { nome: "X", descricao: null, permissoes: [] })).id;
    await expect(svc().criar(admin, A, novo({ roleIds: [roleB] }))).rejects.toMatchObject({ code: "UNKNOWN_ROLE" });
  });

  it("grant e deny da mesma chave => 422", async () => {
    await expect(svc().criar(admin, A, novo({ grants: ["analytics.ler"], denies: ["analytics.ler"] }))).rejects.toMatchObject({ code: "GRANT_DENY_CONFLICT" });
  });
});

describe("atualizar", () => {
  let alvo: number;
  beforeEach(async () => {
    alvo = (await svc().criar(admin, A, novo({ roleIds: [roleOperador] }))).id;
  });

  it("altera nome/e-mail; mudanças de acesso incrementam o permissions_version e auditam o diff", async () => {
    const v0 = h.store.users.get(alvo)!.permissionsVersion;
    await svc().atualizar(admin, A, alvo, { nome: "Carlos S." });
    expect(h.store.users.get(alvo)!.permissionsVersion).toBe(v0);
    const r = await svc().atualizar(admin, A, alvo, { grants: ["analytics.ler"], roleIds: [] });
    expect(r).toMatchObject({ grants: ["analytics.ler"], roleIds: [] });
    expect(h.store.users.get(alvo)!.permissionsVersion).toBe(v0 + 1);
    const ev = h.store.auditEvents(AUTH_AUDIT.USER_PERMISSIONS_CHANGED).at(-1)!;
    expect(ev.details).toMatchObject({ roleIds: { removed: [roleOperador] }, grants: { added: ["analytics.ler"] } });
  });

  it("ESCALONAMENTO: gestor não adiciona papel/grant que não tem (403, nada muda); remover é permitido", async () => {
    await expect(svc().atualizar(gestor, A, alvo, { roleIds: [roleOperador, rolePoderoso] })).rejects.toMatchObject({ code: "PRIVILEGE_ESCALATION" });
    await expect(svc().atualizar(gestor, A, alvo, { grants: ["captacao.doadores.gerir"] })).rejects.toMatchObject({ code: "PRIVILEGE_ESCALATION" });
    expect(h.store.users.get(alvo)!.permissionsVersion).toBe(0);
    expect(h.store.toUsuario(h.store.users.get(alvo)!).roleIds).toEqual([roleOperador]);
    await expect(svc().atualizar(gestor, A, alvo, { roleIds: [] })).resolves.toMatchObject({ roleIds: [] });
  });

  it("não altera o próprio acesso (409), mas pode editar o próprio nome", async () => {
    await expect(svc().atualizar(gestor, A, gestorId, { grants: ["usuarios.gerir"] })).rejects.toMatchObject({ code: "SELF_MODIFICATION" });
    await expect(svc().atualizar(admin, A, adminId, { isEmpresaAdmin: false })).rejects.toMatchObject({ code: "SELF_MODIFICATION" });
    await expect(svc().atualizar(gestor, A, gestorId, { nome: "Gestor Novo" })).resolves.toMatchObject({ nome: "Gestor Novo" });
  });

  it("só administrador altera administrador (ou o flag)", async () => {
    await expect(svc().atualizar(gestor, A, adminId, { nome: "Hack" })).rejects.toMatchObject({ code: "ADMIN_ONLY" });
    await expect(svc().atualizar(gestor, A, alvo, { isEmpresaAdmin: true })).rejects.toMatchObject({ code: "ADMIN_ONLY" });
  });

  it("com outro administrador ativo, rebaixar é permitido", async () => {
    const outro = await svc().criar(admin, A, novo({ email: "adm2@acme.com", isEmpresaAdmin: true }));
    await expect(svc().atualizar(admin, A, outro.id, { isEmpresaAdmin: false })).resolves.toMatchObject({ isEmpresaAdmin: false });
  });

  it("rebaixar o único admin por outro ator => 409 LAST_ADMIN", async () => {
    const superAdmin = await seedSuperAdmin(h);
    const ator = await h.identidade.services.atores.resolver({ userId: superAdmin.id, empresaId: null, isSuperAdmin: true, permissions: new Set() });
    await expect(svc().atualizar(ator, A, adminId, { isEmpresaAdmin: false })).rejects.toMatchObject({ kind: "conflict", code: "LAST_ADMIN" });
    expect(h.store.users.get(adminId)!.isEmpresaAdmin).toBe(true);
  });

  it("ISOLAMENTO: usuário de outra empresa => 404", async () => {
    const adminB = await seedUsuario(h, B, "admin@beta.com", { isEmpresaAdmin: true });
    await expect(svc().atualizar(admin, A, adminB.id, { nome: "x1" })).rejects.toMatchObject({ kind: "not_found" });
    await expect(svc().obter(A, adminB.id)).rejects.toMatchObject({ kind: "not_found" });
    await expect(svc().desativar(admin, A, adminB.id)).rejects.toMatchObject({ kind: "not_found" });
    await expect(svc().ativar(admin, A, adminB.id)).rejects.toMatchObject({ kind: "not_found" });
    await expect(svc().desbloquear(admin, A, adminB.id)).rejects.toMatchObject({ kind: "not_found" });
    await expect(svc().redefinirSenha(admin, A, adminB.id, "nova-senha-123")).rejects.toMatchObject({ kind: "not_found" });
    expect(h.store.users.get(adminB.id)).toMatchObject({ nome: "admin", isActive: true, passwordHash: "fake$senha-correta-123" });
  });

  it("não move usuário entre empresas (empresa não é editável)", async () => {
    const r = await svc().atualizar(admin, A, alvo, { nome: "Novo", ...({ empresaId: B } as object) });
    expect(r.empresaId).toBe(A);
  });
});

describe("desativar / ativar / desbloquear / redefinir senha", () => {
  let alvo: number;
  beforeEach(async () => {
    alvo = (await svc().criar(admin, A, novo())).id;
  });

  it("desativar revoga TODAS as sessões, incrementa a versão e audita; ativar reverte", async () => {
    const login = await h.identidade.services.login.login({ scope: { kind: "unificado", slug: "acme" }, email: "carlos@acme.com", senha: "senha-inicial-1", ipHash: null, userAgent: null });
    expect(login.tokens.refreshToken).toBeTruthy();
    const r = await svc().desativar(admin, A, alvo);
    expect(r.isActive).toBe(false);
    expect([...h.store.tokens.values()].filter((t) => t.userId === alvo).every((t) => t.revokedAt !== null)).toBe(true);
    expect(h.store.users.get(alvo)!.permissionsVersion).toBe(1);
    expect(h.store.auditEvents(AUTH_AUDIT.USER_DEACTIVATED)).toHaveLength(1);
    await svc().desativar(admin, A, alvo); // idempotente
    expect(h.store.auditEvents(AUTH_AUDIT.USER_DEACTIVATED)).toHaveLength(1);
    expect((await svc().ativar(admin, A, alvo)).isActive).toBe(true);
    expect(h.store.auditEvents(AUTH_AUDIT.USER_ACTIVATED)).toHaveLength(1);
  });

  it("não se desativa (409) e gestor não desativa administrador", async () => {
    await expect(svc().desativar(admin, A, adminId)).rejects.toMatchObject({ code: "SELF_DEACTIVATION" });
    await expect(svc().desativar(gestor, A, adminId)).rejects.toMatchObject({ code: "ADMIN_ONLY" });
  });

  it("último administrador ativo: 409; com 2, desativa um", async () => {
    const superAdmin = await seedSuperAdmin(h);
    const root = await h.identidade.services.atores.resolver({ userId: superAdmin.id, empresaId: null, isSuperAdmin: true, permissions: new Set() });
    await expect(svc().desativar(root, A, adminId)).rejects.toMatchObject({ kind: "conflict", code: "LAST_ADMIN" });
    expect(h.store.users.get(adminId)!.isActive).toBe(true);
    const adm2 = await svc().criar(admin, A, novo({ email: "adm2@acme.com", isEmpresaAdmin: true }));
    await expect(svc().desativar(root, A, adminId)).resolves.toMatchObject({ isActive: false });
    await expect(svc().desativar(root, A, adm2.id)).rejects.toMatchObject({ code: "LAST_ADMIN" });
  });

  it("CONCORRÊNCIA: dois admins se desativando ao mesmo tempo => exatamente um sucesso e um 409", async () => {
    const adm2 = await svc().criar(admin, A, novo({ email: "adm2@acme.com", isEmpresaAdmin: true }));
    const ator2 = await atorDe(adm2.id, A);
    for (let i = 0; i < 20; i++) {
      // reativa ambos entre as rodadas
      for (const id of [adminId, adm2.id]) await h.uow.repos.usuarios.update(A, id, { isActive: true });
      const r = await Promise.allSettled([svc().desativar(admin, A, adm2.id), svc().desativar(ator2, A, adminId)]);
      expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      const rej = r.find((x) => x.status === "rejected") as PromiseRejectedResult;
      expect(rej.reason).toMatchObject({ kind: "conflict", code: "LAST_ADMIN" });
      expect([...h.store.users.values()].filter((u) => u.empresaId === A && u.isEmpresaAdmin && u.isActive)).toHaveLength(1);
    }
  });

  it("desbloquear zera falhas e bloqueio, audita; só admin desbloqueia admin", async () => {
    await h.uow.repos.usuarios.update(A, alvo, { failedAttempts: 5, lockedUntil: new Date(h.clock.now().getTime() + 600_000) });
    expect((await svc().obter(A, alvo)).bloqueado).toBe(true);
    const r = await svc().desbloquear(gestor, A, alvo);
    expect(r).toMatchObject({ bloqueado: false, bloqueadoAte: null });
    expect(h.store.users.get(alvo)!.failedAttempts).toBe(0);
    expect(h.store.auditEvents(AUTH_AUDIT.USER_UNLOCKED)).toHaveLength(1);
    await expect(svc().desbloquear(gestor, A, adminId)).rejects.toMatchObject({ code: "ADMIN_ONLY" });
  });

  it("redefinir senha: política, troca obrigatória, desbloqueia, revoga sessões; não vale para si mesmo", async () => {
    await expect(svc().redefinirSenha(admin, A, alvo, "curta")).rejects.toMatchObject({ code: "WEAK_PASSWORD" });
    await expect(svc().redefinirSenha(admin, A, adminId, "nova-senha-123")).rejects.toMatchObject({ code: "SELF_MODIFICATION" });
    await h.uow.repos.usuarios.update(A, alvo, { mustChangePassword: false, failedAttempts: 4 });
    const r = await svc().redefinirSenha(admin, A, alvo, "nova-senha-123");
    expect(r.mustChangePassword).toBe(true);
    expect(h.store.users.get(alvo)).toMatchObject({ passwordHash: "fake$nova-senha-123", failedAttempts: 0, permissionsVersion: 1 });
    expect(h.store.auditEvents(AUTH_AUDIT.PASSWORD_RESET)).toHaveLength(1);
  });
});

describe("listar / obter", () => {
  it("só da empresa, paginado e com busca; sem hash de senha", async () => {
    const adminB = await seedUsuario(h, B, "admin@beta.com", { isEmpresaAdmin: true });
    await svc().criar(admin, A, novo());
    const todos = await svc().listar(A, { page: 1, pageSize: 50 });
    expect(todos.total).toBe(3);
    expect(todos.items.map((u) => u.id)).not.toContain(adminB.id);
    expect(JSON.stringify(todos)).not.toMatch(/passwordHash|fake\$/);
    expect((await svc().listar(A, { busca: "carlos", page: 1, pageSize: 50 })).items.map((u) => u.email)).toEqual(["carlos@acme.com"]);
    expect((await svc().listar(A, { page: 2, pageSize: 2 })).items).toHaveLength(1);
  });
});

describe("ESCALONAMENTO por conta alheia: agir sobre outro usuário exige alvo ⊆ ator (ou admin/super-admin)", () => {
  // gestor: usuarios.gerir (+ler), app.acessar, salas.ler. chefe: papeis.gerir (+ler) => não contido no gestor.
  let chefe: number;
  let estagiario: number;
  const snapshot = (id: number) => {
    const u = h.store.users.get(id)!;
    return { email: u.email, hash: u.passwordHash, ativo: u.isActive, bloqueio: u.lockedUntil, falhas: u.failedAttempts, versao: u.permissionsVersion };
  };

  beforeEach(async () => {
    chefe = (await seedUsuario(h, A, "chefe@acme.com", { grants: ["papeis.gerir"], senha: "senha-do-chefe-1" })).id;
    estagiario = (await seedUsuario(h, A, "estagiario@acme.com", { grants: ["app.acessar"] })).id;
  });

  it("A(usuarios.gerir) NÃO toma a conta de B(papeis.gerir): redefinir senha, desativar, trocar e-mail, desbloquear => 403 PRIVILEGE_ESCALATION, nada muda", async () => {
    await h.uow.repos.usuarios.update(A, chefe, { failedAttempts: 5, lockedUntil: new Date(h.clock.now().getTime() + 600_000) });
    const antes = snapshot(chefe);
    const tentativas = [
      () => svc().redefinirSenha(gestor, A, chefe, "senha-do-atacante-1"),
      () => svc().desativar(gestor, A, chefe),
      () => svc().atualizar(gestor, A, chefe, { email: "atacante@evil.com" }),
      () => svc().atualizar(gestor, A, chefe, { nome: "Outro Nome" }),
      () => svc().desbloquear(gestor, A, chefe),
    ];
    for (const t of tentativas) await expect(t()).rejects.toMatchObject({ kind: "forbidden", code: "PRIVILEGE_ESCALATION" });
    expect(snapshot(chefe)).toEqual(antes);
    expect(h.store.auditEvents(AUTH_AUDIT.PASSWORD_RESET)).toHaveLength(0);

    // ativar: conta já inativa (por um admin) também não é reativada pelo gestor
    await svc().desativar(admin, A, chefe);
    await expect(svc().ativar(gestor, A, chefe)).rejects.toMatchObject({ code: "PRIVILEGE_ESCALATION" });
    expect(h.store.users.get(chefe)!.isActive).toBe(false);
  });

  it("A age sobre usuário contido nas próprias permissões (todas as operações)", async () => {
    await expect(svc().atualizar(gestor, A, estagiario, { nome: "Novo Nome", email: "novo@acme.com" })).resolves.toMatchObject({ email: "novo@acme.com" });
    await expect(svc().redefinirSenha(gestor, A, estagiario, "senha-provisoria-1")).resolves.toMatchObject({ mustChangePassword: true });
    await expect(svc().desbloquear(gestor, A, estagiario)).resolves.toBeTruthy();
    await expect(svc().desativar(gestor, A, estagiario)).resolves.toMatchObject({ isActive: false });
    await expect(svc().ativar(gestor, A, estagiario)).resolves.toMatchObject({ isActive: true });
  });

  it("o contido é medido pelas permissões EFETIVAS (grants − denies, dentro do teto), não pelos grants crus", async () => {
    // chefe tem papeis.gerir negado: efetivas = {app.acessar} => contido no gestor
    await h.uow.repos.usuarios.replaceOverrides(A, chefe, ["app.acessar"], ["papeis.gerir"], null);
    await expect(svc().redefinirSenha(gestor, A, chefe, "senha-provisoria-1")).resolves.toBeTruthy();
    // teto sem papeis.*: a permissão cai fora do teto e não conta
    await h.uow.repos.usuarios.replaceOverrides(A, chefe, ["app.acessar", "papeis.gerir"], [], null);
    await expect(svc().desativar(gestor, A, chefe)).rejects.toMatchObject({ code: "PRIVILEGE_ESCALATION" });
    await h.uow.repos.empresas.update(A, { permissoesTeto: ["app.acessar", "usuarios.gerir", "cadastros.salas.ler"] });
    await expect(svc().desativar(await atorDe(gestorId, A), A, chefe)).resolves.toMatchObject({ isActive: false });
  });

  it("administrador e super-admin agem sobre qualquer usuário da empresa (inclusive com mais permissões)", async () => {
    await expect(svc().redefinirSenha(admin, A, chefe, "senha-provisoria-1")).resolves.toBeTruthy();
    const sa = await seedSuperAdmin(h, "root2@plataforma.com");
    const root = await h.identidade.services.atores.resolver({ userId: sa.id, empresaId: null, isSuperAdmin: true, permissions: new Set() });
    await expect(svc().desbloquear(root, A, chefe)).resolves.toBeTruthy();
    await expect(svc().atualizar(root, A, chefe, { email: "chefe2@acme.com" })).resolves.toMatchObject({ email: "chefe2@acme.com" });
  });

  it("editar a si mesmo (nome/e-mail) continua permitido sem checar contenção", async () => {
    await expect(svc().atualizar(gestor, A, gestorId, { nome: "Gestor Novo" })).resolves.toMatchObject({ nome: "Gestor Novo" });
  });

  it("alvo em outra empresa continua 404 (antes de qualquer checagem de contenção)", async () => {
    const outro = await seedUsuario(h, B, "x@beta.com", { grants: ["papeis.gerir"] });
    await expect(svc().redefinirSenha(gestor, A, outro.id, "senha-provisoria-1")).rejects.toMatchObject({ kind: "not_found" });
  });
});

describe("denies REMOVIDOS contam como concessão (reativam a permissão)", () => {
  let analista: number;
  let alvo: number;
  beforeEach(async () => {
    analista = (await h.uow.repos.roles.create(A, { nome: "Analista", descricao: null, permissoes: ["app.acessar", "analytics.ler"] })).id;
    // efetivas do alvo = {app.acessar} (analytics.ler está negado) => contido no gestor, que NÃO possui analytics.ler
    alvo = (await seedUsuario(h, A, "alvo@acme.com", { roleIds: [analista], denies: ["analytics.ler"] })).id;
  });

  it("gestor que não possui a chave não consegue remover o deny (403 PRIVILEGE_ESCALATION, nada muda)", async () => {
    await expect(svc().atualizar(gestor, A, alvo, { denies: [] })).rejects.toMatchObject({ kind: "forbidden", code: "PRIVILEGE_ESCALATION" });
    expect(h.store.overrides.filter((o) => o.userId === alvo && o.effect === "deny").map((o) => o.key)).toEqual(["analytics.ler"]);
    expect(h.store.users.get(alvo)!.permissionsVersion).toBe(0);
  });

  it("manter o deny (sem diff) e ADICIONAR denies continuam permitidos sem possuir a chave", async () => {
    await expect(svc().atualizar(gestor, A, alvo, { denies: ["analytics.ler"] })).resolves.toBeTruthy();
    await expect(svc().atualizar(gestor, A, alvo, { denies: ["analytics.ler", "cadastros.unidades.escrever"] })).resolves.toBeTruthy();
  });

  it("ator que possui a chave (ou administrador) remove o deny", async () => {
    await h.uow.repos.usuarios.replaceOverrides(A, gestorId, ["usuarios.gerir", "app.acessar", "cadastros.salas.ler", "analytics.ler"], [], null);
    const gestor2 = await atorDe(gestorId, A);
    await expect(svc().atualizar(gestor2, A, alvo, { denies: [] })).resolves.toMatchObject({ denies: [] });
    await svc().atualizar(admin, A, alvo, { denies: ["analytics.ler"] });
    await expect(svc().atualizar(admin, A, alvo, { denies: [] })).resolves.toMatchObject({ denies: [] });
  });

  it("deny residual fora do teto (inócuo) pode ser limpo sem possuir a chave", async () => {
    await h.uow.repos.usuarios.replaceOverrides(A, alvo, [], ["analytics.ler"], null);
    await h.uow.repos.empresas.update(A, { permissoesTeto: ["app.acessar", "usuarios.gerir", "cadastros.salas.ler"] });
    await expect(svc().atualizar(gestor, A, alvo, { denies: [] })).resolves.toMatchObject({ denies: [] });
  });

  it("remover PAPEL nunca reativa permissão: permitido sem possuir o que o papel concede", async () => {
    // o alvo só é gerenciável porque o papel foi neutralizado por deny; removê-lo apenas reduz acesso
    await expect(svc().atualizar(gestor, A, alvo, { roleIds: [] })).resolves.toMatchObject({ roleIds: [] });
  });
});
