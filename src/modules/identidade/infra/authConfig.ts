import { getAuthMode, type AuthMode } from "../../../platform/auth/authPort.ts";
import type { AuthPolicy } from "../application/config.ts";
import { DEFAULT_LOCKOUT } from "../domain/usuario.ts";

const JWT_SECRET_MIN_BYTES = 32;

export interface AuthConfig {
  readonly mode: AuthMode;
  readonly accessTtlSec: number;
  readonly policy: AuthPolicy;
  /** Cookies Secure em tudo que não for desenvolvimento/teste (NODE_ENV ausente => Secure). */
  readonly secureCookies: boolean;
}

function int(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw?.trim());
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

export function readAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const lockMs = int(env.AUTH_LOCKOUT_MINUTES, DEFAULT_LOCKOUT.lockMs / 60_000, 1, 1440) * 60_000;
  return {
    mode: getAuthMode(env),
    // access curto: 10 a 15 minutos (padrão 15)
    accessTtlSec: int(env.AUTH_ACCESS_TTL_MINUTES, 15, 10, 15) * 60,
    policy: {
      lockout: {
        maxFailures: int(env.AUTH_LOCKOUT_MAX_FAILURES, DEFAULT_LOCKOUT.maxFailures, 3, 20),
        lockMs: lockMs,
        maxLockMs: Math.max(lockMs, int(env.AUTH_LOCKOUT_MAX_MINUTES, DEFAULT_LOCKOUT.maxLockMs / 60_000, 1, 10_080) * 60_000),
      },
      refreshTtlMs: int(env.AUTH_REFRESH_TTL_DAYS, 7, 1, 30) * 24 * 3_600_000,
      refreshGraceMs: int(env.AUTH_REFRESH_GRACE_SECONDS, 10, 0, 60) * 1000,
    },
    secureCookies: env.NODE_ENV !== "development" && env.NODE_ENV !== "test",
  };
}

export class AuthConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthConfigError";
  }
}

/** Segredo do JWT: no mínimo 32 bytes. */
export function readJwtSecret(env: NodeJS.ProcessEnv = process.env): string {
  const secret = env.AUTH_JWT_SECRET ?? "";
  if (Buffer.byteLength(secret, "utf8") < JWT_SECRET_MIN_BYTES) {
    throw new AuthConfigError(`AUTH_JWT_SECRET ausente ou com menos de ${JWT_SECRET_MIN_BYTES} bytes (gere com: openssl rand -base64 48)`);
  }
  return secret;
}

/** Boot: com AUTH_MODE=local o segredo é obrigatório (o processo não sobe sem ele). No modo barramento não exige nada. */
export function assertAuthConfig(env: NodeJS.ProcessEnv = process.env): void {
  if (getAuthMode(env) === "local") readJwtSecret(env);
}
