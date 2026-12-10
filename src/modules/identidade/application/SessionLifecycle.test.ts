import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_AUTH_POLICY, createHarness, seedEmpresa, seedUsuario, type Harness } from "../../../test/identidadeFakes.ts";
import { AUTH_AUDIT } from "../domain/auditEvents.ts";
import type { SessionTokens } from "./SessionService.ts";

const CLIENT = { ipHash: "iphash", userAgent: "vitest" };
let h: Harness;
let empresaId: number;
let userId: number;

const login = async (): Promise<SessionTokens> =>
  (await h.identidade.services.login.login({ scope: { kind: "unificado", slug: "acme" }, email: "ana@acme.com", senha: "senha-correta-123", ...CLIENT })).tokens;
const refresh = (t: string) => h.identidade.services.refresh.refresh(t, CLIENT);

beforeEach(async () => {
  h = createHarness();
  empresaId = (await seedEmpresa(h, "acme")).id;
  userId = (await seedUsuario(h, empresaId, "ana@acme.com")).id;
});

describe("refresh rotativo", () => {
  it("rotaciona na mesma família: o antigo é revogado e aponta para o novo", async () => {
    const s1 = await login();
    const s2 = await refresh(s1.refreshToken);
    expect(s2.refreshToken).not.toBe(s1.refreshToken);
    const rows = [...h.store.tokens.values()];
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.familyId)).size).toBe(1);
    const antigo = rows.find((r) => r.tokenHash === h.tokens.hashRefreshToken(s1.refreshToken))!;
    expect(antigo.revokedAt).not.toBeNull();
    expect(antigo.replacedById).toBe(rows.find((r) => r.id !== antigo.id)!.id);
    // o novo funciona
    await refresh(s2.refreshToken);
  });

  it("REUSO malicioso (fora da carência): 401 e a família inteira é revogada (inclusive o token mais novo)", async () => {
    const s1 = await login();
    const s2 = await refresh(s1.refreshToken);
    h.clock.advance(10_001); // carência de 10 s esgotada
    await expect(refresh(s1.refreshToken)).rejects.toMatchObject({ kind: "unauthenticated", code: "INVALID_SESSION" });
    expect([...h.store.tokens.values()].every((t) => t.revokedAt !== null)).toBe(true);
    expect(h.store.auditEvents(AUTH_AUDIT.REFRESH_REUSE)).toHaveLength(1);
    await expect(refresh(s2.refreshToken)).rejects.toMatchObject({ code: "INVALID_SESSION" }); // família já revogada
    expect(h.store.auditEvents(AUTH_AUDIT.REFRESH_REUSE)).toHaveLength(2);
  });

  it("CARÊNCIA (corrida legítima): refresh recém-rotacionado devolve só um access novo, sem revogar nem rotacionar", async () => {
    const s1 = await login();
    const s2 = await refresh(s1.refreshToken);
    h.clock.advance(3_000);
    const dup = await refresh(s1.refreshToken);
    expect(dup.accessToken).toBeTruthy();
    expect(dup.refreshToken).toBeUndefined();
    expect(dup.refreshExpiresAt).toBeUndefined();
    expect(await h.tokens.verifyAccess(dup.accessToken)).toMatchObject({ sub: userId, emp: empresaId });
    expect([...h.store.tokens.values()]).toHaveLength(2); // nenhum elo novo
    expect(h.store.auditEvents(AUTH_AUDIT.REFRESH_GRACE)).toHaveLength(1);
    expect(h.store.auditEvents(AUTH_AUDIT.REFRESH_REUSE)).toHaveLength(0);
    await refresh(s2.refreshToken); // o refresh vigente segue funcionando
  });

  it("carência não vale com o sucessor revogado (logout/rotação seguinte) nem com a carência desligada", async () => {
    const s1 = await login();
    const s2 = await refresh(s1.refreshToken);
    await refresh(s2.refreshToken); // s2 rotacionado: s1 deixa de ter sucessor ativo
    await expect(refresh(s1.refreshToken)).rejects.toMatchObject({ code: "INVALID_SESSION" });
    expect(h.store.auditEvents(AUTH_AUDIT.REFRESH_REUSE)).toHaveLength(1);

    const outro = await login();
    const o2 = await refresh(outro.refreshToken);
    await h.identidade.services.logout.logout(o2.refreshToken, "iphash");
    await expect(refresh(outro.refreshToken)).rejects.toMatchObject({ code: "INVALID_SESSION" });

    const semCarencia = createHarness({ policy: { ...DEFAULT_AUTH_POLICY, refreshGraceMs: 0 } });
    const e = await seedEmpresa(semCarencia, "acme");
    await seedUsuario(semCarencia, e.id, "ana@acme.com");
    const t1 = (await semCarencia.identidade.services.login.login({ scope: { kind: "unificado", slug: "acme" }, email: "ana@acme.com", senha: "senha-correta-123", ...CLIENT })).tokens;
    await semCarencia.identidade.services.refresh.refresh(t1.refreshToken, CLIENT);
    await expect(semCarencia.identidade.services.refresh.refresh(t1.refreshToken, CLIENT)).rejects.toMatchObject({ code: "INVALID_SESSION" });
  });

  it("refresh concorrente com o mesmo token: um rotaciona e o outro cai na carência (ambos válidos, família viva)", async () => {
    const s1 = await login();
    const [a, b] = await Promise.all([refresh(s1.refreshToken), refresh(s1.refreshToken)]);
    expect([a.refreshToken, b.refreshToken].filter(Boolean)).toHaveLength(1);
    expect([...h.store.tokens.values()].filter((t) => t.revokedAt === null)).toHaveLength(1);
    const vigente = (a.refreshToken ?? b.refreshToken)!;
    await refresh(vigente);
  });

  it("usuário desativado durante a carência não recebe access novo", async () => {
    const s1 = await login();
    await refresh(s1.refreshToken);
    await h.uow.repos.usuarios.update(empresaId, userId, { isActive: false });
    await expect(refresh(s1.refreshToken)).rejects.toMatchObject({ code: "INVALID_SESSION" });
  });

  it("token desconhecido, expirado, usuário desativado e empresa inativa => 401", async () => {
    await expect(refresh("desconhecido")).rejects.toMatchObject({ code: "INVALID_SESSION" });

    const exp = await login();
    h.clock.advance(7 * 86_400_000 + 1);
    await expect(refresh(exp.refreshToken)).rejects.toMatchObject({ code: "INVALID_SESSION" });

    h.clock.advance(-(7 * 86_400_000 + 1));
    const s = await login();
    await h.uow.repos.usuarios.update(empresaId, userId, { isActive: false });
    await expect(refresh(s.refreshToken)).rejects.toMatchObject({ code: "INVALID_SESSION" });
    await h.uow.repos.usuarios.update(empresaId, userId, { isActive: true });

    const s3 = await login();
    await h.uow.repos.empresas.update(empresaId, { isActive: false });
    await expect(refresh(s3.refreshToken)).rejects.toMatchObject({ code: "INVALID_SESSION" });
  });

  it("o refresh novo carrega o permissions_version atual no access", async () => {
    const s1 = await login();
    await h.uow.repos.usuarios.update(empresaId, userId, { bumpVersion: true });
    const s2 = await refresh(s1.refreshToken);
    expect((await h.tokens.verifyAccess(s2.accessToken))!.ver).toBe(1);
  });
});

describe("logout", () => {
  it("revoga a família, audita e invalida o cache; é idempotente", async () => {
    const s1 = await login();
    await h.identidade.services.logout.logout(s1.refreshToken, "iph");
    expect([...h.store.tokens.values()].every((t) => t.revokedAt !== null)).toBe(true);
    expect(h.store.auditEvents(AUTH_AUDIT.LOGOUT)).toHaveLength(1);
    await expect(refresh(s1.refreshToken)).rejects.toMatchObject({ code: "INVALID_SESSION" });
    await h.identidade.services.logout.logout(s1.refreshToken, null);
    await h.identidade.services.logout.logout(undefined, null);
    await h.identidade.services.logout.logout("desconhecido", null);
    expect(h.store.auditEvents(AUTH_AUDIT.LOGOUT)).toHaveLength(2); // o 2º logout do mesmo token ainda o encontra (já revogado)
  });
});

describe("trocar senha", () => {
  const trocar = (atual: string, nova: string) => h.identidade.services.trocarSenha.trocar(userId, empresaId, atual, nova, CLIENT);

  it("troca: exige a atual, aplica política, revoga TODAS as sessões e devolve sessão nova sem a obrigação de troca", async () => {
    await h.uow.repos.usuarios.update(empresaId, userId, { mustChangePassword: true });
    const s1 = await login();
    const r = await trocar("senha-correta-123", "nova-senha-456");
    expect(r.me.usuario.mustChangePassword).toBe(false);
    await expect(refresh(s1.refreshToken)).rejects.toMatchObject({ code: "INVALID_SESSION" });
    const u = h.store.users.get(userId)!;
    expect(u.passwordHash).toBe("fake$nova-senha-456");
    expect(u.permissionsVersion).toBe(1);
    expect((await h.tokens.verifyAccess(r.tokens.accessToken))!.ver).toBe(1);
    await refresh(r.tokens.refreshToken); // a sessão nova vale
    expect(h.store.auditEvents(AUTH_AUDIT.PASSWORD_CHANGED)).toHaveLength(1);
  });

  it("senha atual errada conta no lockout do login (5 => bloqueia); bloqueado não troca nem com a senha certa; sucesso zera", async () => {
    for (let i = 0; i < 4; i++) await expect(trocar("errada-errada-1", "nova-senha-456")).rejects.toMatchObject({ code: "WRONG_CURRENT_PASSWORD" });
    expect(h.store.users.get(userId)!.failedAttempts).toBe(4);
    expect(h.store.auditEvents(AUTH_AUDIT.LOGIN_FAILED).filter((e) => (e.details as any)?.motivo === "troca_senha")).toHaveLength(4);
    await trocar("senha-correta-123", "nova-senha-456"); // sucesso zera o contador
    expect(h.store.users.get(userId)!.failedAttempts).toBe(0);
    for (let i = 0; i < 5; i++) await expect(trocar("errada-errada-1", "outra-senha-789")).rejects.toMatchObject({ code: "WRONG_CURRENT_PASSWORD" });
    expect(h.store.auditEvents(AUTH_AUDIT.LOGIN_LOCKED)).toHaveLength(1);
    expect(h.store.users.get(userId)!.lockedUntil).not.toBeNull();
    await expect(trocar("nova-senha-456", "outra-senha-789")).rejects.toMatchObject({ code: "WRONG_CURRENT_PASSWORD" });
    expect(h.store.users.get(userId)!.passwordHash).toBe("fake$nova-senha-456");
    // e o login também fica bloqueado (mesmo lockout)
    await expect(h.identidade.services.login.login({ scope: { kind: "unificado", slug: "acme" }, email: "ana@acme.com", senha: "nova-senha-456", ...CLIENT })).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
  });

  it("recusa: senha atual errada (422), fraca (422), igual à atual (422) e usuário inexistente (401)", async () => {
    await expect(trocar("errada-errada-1", "nova-senha-456")).rejects.toMatchObject({ kind: "invalid", code: "WRONG_CURRENT_PASSWORD" });
    await expect(trocar("senha-correta-123", "curta")).rejects.toMatchObject({ kind: "invalid", code: "WEAK_PASSWORD" });
    await expect(trocar("senha-correta-123", "senha-correta-123")).rejects.toMatchObject({ code: "SAME_PASSWORD" });
    await expect(h.identidade.services.trocarSenha.trocar(999, empresaId, "a", "nova-senha-456", CLIENT)).rejects.toMatchObject({ code: "INVALID_SESSION" });
    expect(h.store.users.get(userId)!.passwordHash).toBe("fake$senha-correta-123");
  });
});
