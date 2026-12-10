import { describe, expect, it } from "vitest";
import { DEFAULT_LOCKOUT, Usuario, type UsuarioProps } from "./usuario.ts";

const NOW = new Date("2026-12-09T12:00:00Z");
const min = (n: number) => n * 60_000;

const base = (over: Partial<UsuarioProps> = {}): Usuario =>
  new Usuario({
    id: 1, empresaId: 1, nome: "Ana", email: "ana@x.com", passwordHash: "h", isActive: true, isSuperAdmin: false, isEmpresaAdmin: false,
    mustChangePassword: false, lastLoginAt: null, failedAttempts: 0, lockedUntil: null, permissionsVersion: 0, roleIds: [], grants: [], denies: [], ...over,
  });

describe("Usuario: lockout", () => {
  it("padrão: 5 falhas, 15 minutos", () => {
    expect(DEFAULT_LOCKOUT).toEqual({ maxFailures: 5, lockMs: min(15), maxLockMs: min(60) });
  });

  it("conta falhas sem bloquear antes do limite", () => {
    let u = base();
    for (let i = 1; i <= 4; i++) {
      const r = u.recordFailure(NOW);
      expect(r.locked).toBe(false);
      expect(r.usuario.failedAttempts).toBe(i);
      expect(r.usuario.isLocked(NOW)).toBe(false);
      u = r.usuario;
    }
  });

  it("a 5ª falha bloqueia por 15 minutos e sinaliza locked", () => {
    const r = base({ failedAttempts: 4 }).recordFailure(NOW);
    expect(r.locked).toBe(true);
    expect(r.usuario.lockedUntil).toEqual(new Date(NOW.getTime() + min(15)));
    expect(r.usuario.isLocked(NOW)).toBe(true);
    expect(r.usuario.isLocked(new Date(NOW.getTime() + min(15)))).toBe(false);
    expect(r.usuario.canAuthenticate(NOW)).toBe(false);
  });

  it("backoff progressivo: bloqueio expirado NÃO zera o contador; a falha seguinte bloqueia o dobro, até o teto", () => {
    const expirado = base({ failedAttempts: 5, lockedUntil: new Date(NOW.getTime() - 1) });
    const r1 = expirado.recordFailure(NOW);
    expect(r1.locked).toBe(true);
    expect(r1.usuario.failedAttempts).toBe(6);
    expect(r1.usuario.lockedUntil).toEqual(new Date(NOW.getTime() + min(30)));
    const r2 = r1.usuario.with({ lockedUntil: null }).recordFailure(NOW);
    expect(r2.usuario.lockedUntil).toEqual(new Date(NOW.getTime() + min(60)));
    const r3 = r2.usuario.with({ lockedUntil: null }).recordFailure(NOW);
    expect(r3.usuario.lockedUntil).toEqual(new Date(NOW.getTime() + min(60))); // teto
    expect(base({ failedAttempts: 500 }).recordFailure(NOW).usuario.lockedUntil).toEqual(new Date(NOW.getTime() + min(60)));
  });

  it("teto menor que o 1º bloqueio nunca encurta o bloqueio", () => {
    const r = base({ failedAttempts: 2 }).recordFailure(NOW, { maxFailures: 3, lockMs: min(10), maxLockMs: min(1) });
    expect(r.usuario.lockedUntil).toEqual(new Date(NOW.getTime() + min(10)));
  });

  it("política configurável", () => {
    const r = base({ failedAttempts: 2 }).recordFailure(NOW, { maxFailures: 3, lockMs: min(1), maxLockMs: min(5) });
    expect(r.locked).toBe(true);
    expect(r.usuario.lockedUntil).toEqual(new Date(NOW.getTime() + min(1)));
  });

  it("recordSuccess zera falhas/bloqueio e registra o último login", () => {
    const u = base({ failedAttempts: 3, lockedUntil: new Date(NOW.getTime() + 1000) }).recordSuccess(NOW);
    expect(u).toMatchObject({ failedAttempts: 0, lockedUntil: null, lastLoginAt: NOW });
  });

  it("unlock limpa o bloqueio sem mexer no login", () => {
    const u = base({ failedAttempts: 5, lockedUntil: new Date(NOW.getTime() + 1000) }).unlock();
    expect(u.failedAttempts).toBe(0);
    expect(u.lockedUntil).toBeNull();
  });

  it("inativo não autentica; with() é imutável", () => {
    const u = base({ isActive: false });
    expect(u.canAuthenticate(NOW)).toBe(false);
    const v = u.with({ isActive: true });
    expect(u.isActive).toBe(false);
    expect(v.isActive).toBe(true);
    expect(v.toProps().email).toBe("ana@x.com");
  });
});
