import { beforeEach, describe, expect, it } from "vitest";
import { createHarness, seedEmpresa, seedSuperAdmin, seedUsuario, type Harness } from "../../../test/identidadeFakes.ts";
import { IdentidadeError } from "../domain/errors.ts";
import { AUTH_AUDIT } from "../domain/auditEvents.ts";

const CLIENT = { ipHash: "iphash", userAgent: "vitest" };
let h: Harness;
let empresaId: number;

const login = (over: { slug?: string; email?: unknown; senha?: string; scope?: "empresa" | "plataforma" } = {}) =>
  h.identidade.services.login.login({
    scope: over.scope === "plataforma" ? { kind: "plataforma" } : { kind: "unificado", slug: over.slug },
    email: over.email ?? "ana@acme.com",
    senha: over.senha ?? "senha-correta-123",
    ...CLIENT,
  });

const falha = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as IdentidadeError;
  }
  throw new Error("deveria falhar");
};

beforeEach(async () => {
  h = createHarness();
  empresaId = (await seedEmpresa(h, "acme")).id;
  await seedUsuario(h, empresaId, "ana@acme.com");
});

describe("LoginService", () => {
  it("login ok: tokens, me, auditoria, último login; access sem permissões", async () => {
    const r = await login({ slug: "acme" });
    expect(r.me.usuario).toMatchObject({ email: "ana@acme.com", isSuperAdmin: false });
    expect(r.me.empresa).toMatchObject({ slug: "acme" });
    expect(r.tokens.accessToken.split(".")).toHaveLength(3);
    expect(r.tokens.refreshToken).not.toContain(".");
    expect(h.store.auditEvents(AUTH_AUDIT.LOGIN_OK)).toHaveLength(1);
    expect(h.store.users.get(r.me.usuario.id)!.lastLoginAt).toEqual(h.clock.now());
    // só o hash do refresh é persistido
    expect([...h.store.tokens.values()].every((t) => t.tokenHash !== r.tokens.refreshToken)).toBe(true);
  });

  it("sem slug a empresa vem do e-mail; e-mail é normalizado", async () => {
    const padrao = await seedEmpresa(h, "padrao");
    await seedUsuario(h, padrao.id, "bia@padrao.com");
    const r = await login({ email: "  BIA@Padrao.com ", slug: undefined });
    expect(r.me.empresa?.slug).toBe("padrao");
  });

  it("usuário inexistente, senha errada, slug errado, empresa inativa e e-mail inválido: MESMO erro", async () => {
    await seedEmpresa(h, "inativa").then((e) => h.uow.repos.empresas.update(e.id, { isActive: false }));
    const erros = [
      await falha(login({ slug: "acme", email: "nao@existe.com" })),
      await falha(login({ slug: "acme", senha: "errada-errada-1" })),
      await falha(login({ slug: "outra" })),
      await falha(login({ slug: "inativa" })),
      await falha(login({ slug: "acme", email: "isto-nao-e-email" })),
      await falha(login({ slug: "!!" })),
    ];
    for (const e of erros) expect(e).toMatchObject({ kind: "unauthenticated", code: "INVALID_CREDENTIALS", message: "Credenciais inválidas" });
  });

  it("a senha é SEMPRE verificada (mesmo custo) quando o usuário não existe", async () => {
    const antes = h.hasher.verifyCalls;
    await falha(login({ slug: "acme", email: "nao@existe.com" }));
    await falha(login({ slug: "inexistente" }));
    await falha(login({ slug: "acme", email: "invalido" }));
    expect(h.hasher.verifyCalls - antes).toBe(3);
  });

  it("5 falhas bloqueiam; senha correta bloqueada continua igual ao erro genérico; passa após 15 min", async () => {
    for (let i = 0; i < 5; i++) await falha(login({ slug: "acme", senha: "errada-errada-1" }));
    expect(h.store.auditEvents(AUTH_AUDIT.LOGIN_LOCKED)).toHaveLength(1);
    const bloqueado = await falha(login({ slug: "acme" }));
    expect(bloqueado).toMatchObject({ code: "INVALID_CREDENTIALS", message: "Credenciais inválidas" });
    expect(h.store.auditEvents(AUTH_AUDIT.LOGIN_FAILED).at(-1)!.details).toMatchObject({ motivo: "bloqueado" });
    h.clock.advance(15 * 60_000 + 1);
    expect((await login({ slug: "acme" })).me.usuario.email).toBe("ana@acme.com");
  });

  it("backoff progressivo: após o bloqueio expirar, UMA falha re-bloqueia por 30 min, depois 60 (teto); sucesso zera", async () => {
    const user = () => [...h.store.users.values()].find((u) => u.email === "ana@acme.com")!;
    for (let i = 0; i < 5; i++) await falha(login({ slug: "acme", senha: "errada-errada-1" }));
    h.clock.advance(15 * 60_000 + 1);
    await falha(login({ slug: "acme", senha: "errada-errada-1" }));
    expect(user().lockedUntil!.getTime() - h.clock.now().getTime()).toBe(30 * 60_000);
    h.clock.advance(30 * 60_000 + 1);
    await falha(login({ slug: "acme", senha: "errada-errada-1" }));
    expect(user().lockedUntil!.getTime() - h.clock.now().getTime()).toBe(60 * 60_000);
    h.clock.advance(60 * 60_000 + 1);
    await falha(login({ slug: "acme", senha: "errada-errada-1" }));
    expect(user().lockedUntil!.getTime() - h.clock.now().getTime()).toBe(60 * 60_000); // teto
    h.clock.advance(60 * 60_000 + 1);
    await login({ slug: "acme" });
    expect(user()).toMatchObject({ failedAttempts: 0, lockedUntil: null });
  });

  it("falhas ainda bloqueadas não estendem o bloqueio; sucesso zera o contador", async () => {
    for (let i = 0; i < 3; i++) await falha(login({ slug: "acme", senha: "errada-errada-1" }));
    await login({ slug: "acme" });
    expect([...h.store.users.values()].find((u) => u.email === "ana@acme.com")!.failedAttempts).toBe(0);
    for (let i = 0; i < 5; i++) await falha(login({ slug: "acme", senha: "errada-errada-1" }));
    const u = [...h.store.users.values()].find((u) => u.email === "ana@acme.com")!;
    const ate = u.lockedUntil;
    await falha(login({ slug: "acme", senha: "errada-errada-1" }));
    expect(u.lockedUntil).toEqual(ate);
  });

  it("usuário inativo não entra (erro genérico)", async () => {
    await seedUsuario(h, empresaId, "off@acme.com");
    const off = (await h.uow.repos.usuarios.findByEmailGlobal("off@acme.com"))!;
    await h.uow.repos.usuarios.update(empresaId, off.id, { isActive: false });
    expect(await falha(login({ slug: "acme", email: "off@acme.com" }))).toMatchObject({ code: "INVALID_CREDENTIALS" });
    expect(h.store.auditEvents(AUTH_AUDIT.LOGIN_FAILED).at(-1)!.details).toMatchObject({ motivo: "inativo" });
  });

  it("login unificado: SEM empresa, a empresa é reconhecida pelo e-mail (usuários de A e de B, e-mails distintos)", async () => {
    const b = await seedEmpresa(h, "beta");
    await seedUsuario(h, b.id, "bia@beta.com", { senha: "outra-senha-123" });
    const ra = await login({ email: "ana@acme.com" });
    const rb = await login({ email: "BIA@beta.com ", senha: "outra-senha-123" });
    expect(ra.me.empresa?.slug).toBe("acme");
    expect(rb.me.empresa?.slug).toBe("beta");
    expect(rb.me.usuario.isSuperAdmin).toBe(false);
    // a sessão é da empresa do usuário (claim emp)
    expect([...h.store.tokens.values()].length).toBe(2);
  });

  it("e-mail é GLOBALMENTE único: o mesmo e-mail em outra empresa (ou em caixa diferente) é recusado", async () => {
    const b = await seedEmpresa(h, "beta");
    await expect(h.uow.repos.usuarios.create({ empresaId: b.id, nome: "Dup", email: "ana@acme.com", passwordHash: "x", isEmpresaAdmin: false, mustChangePassword: true }))
      .rejects.toMatchObject({ kind: "conflict", code: "EMAIL_IN_USE", message: "Este e-mail já está em uso" });
  });

  it("slug LEGADO opcional: se vier, tem de ser o da empresa do usuário; senão erro genérico (sem vazar a empresa)", async () => {
    await seedEmpresa(h, "beta");
    expect((await login({ slug: "acme" })).me.empresa?.slug).toBe("acme");
    expect((await login({ slug: "  " })).me.empresa?.slug).toBe("acme"); // vazio = ausente
    const errado = await falha(login({ slug: "beta" }));
    expect(errado).toMatchObject({ code: "INVALID_CREDENTIALS", message: "Credenciais inválidas" });
    expect(h.store.auditEvents(AUTH_AUDIT.LOGIN_FAILED).at(-1)).toMatchObject({ empresaId: null, targetUserId: null });
    expect(await falha(login({ slug: "inexistente" }))).toMatchObject({ code: "INVALID_CREDENTIALS" });
  });

  it("empresa inativa: erro genérico idêntico, mesmo custo (senha verificada) e sem bloquear o usuário", async () => {
    await h.uow.repos.empresas.update(empresaId, { isActive: false });
    const antes = h.hasher.verifyCalls;
    expect(await falha(login({}))).toMatchObject({ code: "INVALID_CREDENTIALS", message: "Credenciais inválidas" });
    expect(h.hasher.verifyCalls - antes).toBe(1);
    expect(h.store.auditEvents(AUTH_AUDIT.LOGIN_FAILED).at(-1)).toMatchObject({ empresaId, details: { motivo: "desconhecido" } });
  });

  it("super-admin: bloqueio por tentativas na rota de plataforma audita login.failed e login.locked (empresa nula, escopo plataforma)", async () => {
    const sa = await seedSuperAdmin(h);
    for (let i = 0; i < 5; i++) await falha(login({ scope: "plataforma", email: "root@plataforma.com", senha: "errada-errada-1" }));
    const locked = h.store.auditEvents(AUTH_AUDIT.LOGIN_LOCKED);
    expect(locked).toHaveLength(1);
    expect(locked[0]).toMatchObject({ empresaId: null, targetUserId: sa.id, details: { escopo: "plataforma" } });
    expect(typeof (locked[0].details as any).lockedUntil).toBe("string");
    // correta mas bloqueado: mesma resposta genérica, auditada como bloqueado
    expect(await falha(login({ scope: "plataforma", email: "root@plataforma.com", senha: "super-senha-123" }))).toMatchObject({ code: "INVALID_CREDENTIALS" });
    expect(h.store.auditEvents(AUTH_AUDIT.LOGIN_FAILED).at(-1)).toMatchObject({ empresaId: null, details: { motivo: "bloqueado", escopo: "plataforma" } });
    const trilha = await h.identidade.services.auditoria.listar(null, { page: 1, pageSize: 50 });
    expect(trilha.items.map((i) => i.event)).toContain("login.locked");
  });

  it("super-admin entra pelo login unificado (sessão de plataforma, empresa nula); com slug legado NÃO entra; usuário de empresa NÃO entra pela rota de plataforma", async () => {
    await seedSuperAdmin(h);
    expect(await falha(login({ slug: "acme", email: "root@plataforma.com", senha: "super-senha-123" }))).toMatchObject({ code: "INVALID_CREDENTIALS" });
    expect(await falha(login({ scope: "plataforma" }))).toMatchObject({ code: "INVALID_CREDENTIALS" });
    const r = await login({ email: "root@plataforma.com", senha: "super-senha-123" });
    expect(r.me).toMatchObject({ empresa: null, permissoes: ["plataforma.empresas.gerir"], usuario: { isSuperAdmin: true } });
    expect(h.store.auditEvents(AUTH_AUDIT.LOGIN_OK).at(-1)).toMatchObject({ empresaId: null });
    const legado = await login({ scope: "plataforma", email: "root@plataforma.com", senha: "super-senha-123" });
    expect(legado.me.usuario.isSuperAdmin).toBe(true); // rota legada segue funcionando
  });

  it("falha do super-admin pelo login unificado audita escopo plataforma e bloqueia como qualquer usuário", async () => {
    const sa = await seedSuperAdmin(h);
    for (let i = 0; i < 5; i++) await falha(login({ email: "root@plataforma.com", senha: "errada-errada-1" }));
    expect(h.store.auditEvents(AUTH_AUDIT.LOGIN_LOCKED)[0]).toMatchObject({ empresaId: null, targetUserId: sa.id, details: { escopo: "plataforma" } });
  });
});
