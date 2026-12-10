import { describe, expect, it } from "vitest";
import { AuthConfigError, assertAuthConfig, readAuthConfig, readJwtSecret } from "./authConfig.ts";
import { createIpHasher } from "./hashIp.ts";

const env = (e: Record<string, string>) => e as NodeJS.ProcessEnv;
const SECRET = "x".repeat(32);

describe("authConfig", () => {
  it("padrões: modo barramento, access 15 min, refresh 7 dias, lockout 5/15 min", () => {
    const c = readAuthConfig(env({ NODE_ENV: "production" }));
    expect(c.mode).toBe("barramento");
    expect(c.accessTtlSec).toBe(900);
    expect(c.policy).toEqual({ lockout: { maxFailures: 5, lockMs: 900_000, maxLockMs: 3_600_000 }, refreshTtlMs: 7 * 86_400_000, refreshGraceMs: 10_000 });
    expect(c.secureCookies).toBe(true);
  });

  it("Secure fora de dev/teste; ausente NODE_ENV => Secure", () => {
    expect(readAuthConfig(env({ NODE_ENV: "development" })).secureCookies).toBe(false);
    expect(readAuthConfig(env({ NODE_ENV: "test" })).secureCookies).toBe(false);
    expect(readAuthConfig(env({})).secureCookies).toBe(true);
  });

  it("access TTL limitado a 10-15 min; valores inválidos voltam ao padrão", () => {
    expect(readAuthConfig(env({ AUTH_ACCESS_TTL_MINUTES: "10" })).accessTtlSec).toBe(600);
    expect(readAuthConfig(env({ AUTH_ACCESS_TTL_MINUTES: "60" })).accessTtlSec).toBe(900);
    expect(readAuthConfig(env({ AUTH_ACCESS_TTL_MINUTES: "abc" })).accessTtlSec).toBe(900);
  });

  it("lockout e refresh configuráveis", () => {
    const c = readAuthConfig(env({ AUTH_LOCKOUT_MAX_FAILURES: "3", AUTH_LOCKOUT_MINUTES: "30", AUTH_REFRESH_TTL_DAYS: "1", AUTH_REFRESH_GRACE_SECONDS: "0" }));
    expect(c.policy).toEqual({ lockout: { maxFailures: 3, lockMs: 1_800_000, maxLockMs: 3_600_000 }, refreshTtlMs: 86_400_000, refreshGraceMs: 0 });
  });

  it("teto do bloqueio progressivo configurável e nunca abaixo do 1º bloqueio; carência do refresh limitada a 60 s", () => {
    expect(readAuthConfig(env({ AUTH_LOCKOUT_MAX_MINUTES: "240" })).policy.lockout.maxLockMs).toBe(240 * 60_000);
    expect(readAuthConfig(env({ AUTH_LOCKOUT_MINUTES: "120", AUTH_LOCKOUT_MAX_MINUTES: "30" })).policy.lockout.maxLockMs).toBe(120 * 60_000);
    expect(readAuthConfig(env({ AUTH_REFRESH_GRACE_SECONDS: "600" })).policy.refreshGraceMs).toBe(10_000);
  });

  it("AUTH_MODE inválido lança", () => {
    expect(() => readAuthConfig(env({ AUTH_MODE: "xyz" }))).toThrow(/AUTH_MODE/);
  });

  it("segredo do JWT: >= 32 bytes", () => {
    expect(readJwtSecret(env({ AUTH_JWT_SECRET: SECRET }))).toBe(SECRET);
    expect(() => readJwtSecret(env({ AUTH_JWT_SECRET: "curto" }))).toThrow(AuthConfigError);
    expect(() => readJwtSecret(env({}))).toThrow(AuthConfigError);
  });

  it("boot: modo local exige o segredo; barramento não", () => {
    expect(() => assertAuthConfig(env({ AUTH_MODE: "local" }))).toThrow(/AUTH_JWT_SECRET/);
    expect(() => assertAuthConfig(env({ AUTH_MODE: "local", AUTH_JWT_SECRET: SECRET }))).not.toThrow();
    expect(() => assertAuthConfig(env({}))).not.toThrow();
  });
});

describe("createIpHasher", () => {
  it("HMAC estável, sem o IP em claro; sem IP => null", () => {
    const hash = createIpHasher(() => SECRET);
    const a = hash("203.0.113.9");
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(a).toBe(hash("203.0.113.9"));
    expect(a).not.toContain("203");
    expect(hash("203.0.113.10")).not.toBe(a);
    expect(hash(null)).toBeNull();
    expect(createIpHasher(() => `${SECRET}2`)("203.0.113.9")).not.toBe(a);
  });
});
