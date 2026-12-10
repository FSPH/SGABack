import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, setCookie } from "hono/cookie";
import { z, ZodError } from "zod";
import type { AuthContext } from "../../../platform/auth/authPort.ts";
import { networkKey } from "../../../platform/http/ipNetwork.ts";
import { clientIp, tooManyRequests, type RateLimiter } from "../../../platform/http/rateLimit.ts";
import { getAuthMode } from "../../../platform/auth/authPort.ts";
import type { Ator } from "../application/ator.ts";
import type { AtorResolver } from "../application/AtorResolver.ts";
import type { ClientInfo, RefreshResult } from "../application/SessionService.ts";
import { IdentidadeError, type IdentidadeErrorKind } from "../domain/errors.ts";
import { ACCESS_COOKIE, REFRESH_COOKIE, REFRESH_COOKIE_PATH } from "../domain/sessionCookies.ts";

const STATUS: Record<IdentidadeErrorKind, 400 | 401 | 403 | 404 | 409 | 422> = {
  validation: 400, unauthenticated: 401, forbidden: 403, not_found: 404, conflict: 409, invalid: 422,
};

/** Rotas de identidade só existem com AUTH_MODE=local (no modo barramento respondem 404, como se não existissem). */
export const requireLocalMode: MiddlewareHandler = async (c, next) => {
  if (getAuthMode() !== "local") return c.json({ success: false, error: "Route not found" }, 404);
  return next();
};

/** Envolve um handler: IdentidadeError vira {error,message,code} com o status do kind; erro do zod vira 400. */
export const h = (fn: (c: Context) => Promise<Response>) => async (c: Context): Promise<Response> => {
  try {
    return await fn(c);
  } catch (e) {
    if (e instanceof IdentidadeError) return c.json({ error: e.message, message: e.message, code: e.code }, STATUS[e.kind]);
    if (e instanceof ZodError) {
      return c.json({ error: "Dados inválidos", message: "Dados inválidos", code: "VALIDATION", details: e.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, 400);
    }
    throw e;
  }
};

/** Lê e valida o corpo JSON (corpo ausente/inválido => 400 genérico). */
// strict=false no tsconfig faz o z.infer tornar tudo opcional: o tipo de saída é declarado por quem chama (os serviços tipam a entrada).
export async function parseBody<T = any>(c: Context, schema: z.ZodTypeAny): Promise<T> {
  const raw = await c.req.json().catch(() => undefined);
  return schema.parse(raw);
}

export const pageQuery = z.object({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

// ── Cookies de sessão ───────────────────────────────────────────────────────

/** Grava o access e, quando houve rotação, o refresh (na carência do refresh só o access é renovado: o cookie sga_rt fica como está). */
export function setSessionCookies(c: Context, tokens: RefreshResult, secure: boolean): void {
  const common = { httpOnly: true, secure, sameSite: "Lax" as const };
  const accessMaxAge = Math.max(1, Math.floor((tokens.accessExpiresAt.getTime() - Date.now()) / 1000));
  setCookie(c, ACCESS_COOKIE, tokens.accessToken, { ...common, path: "/", maxAge: accessMaxAge });
  if (tokens.refreshToken && tokens.refreshExpiresAt) {
    const refreshMaxAge = Math.max(1, Math.floor((tokens.refreshExpiresAt.getTime() - Date.now()) / 1000));
    setCookie(c, REFRESH_COOKIE, tokens.refreshToken, { ...common, path: REFRESH_COOKIE_PATH, maxAge: refreshMaxAge });
  }
}

export function clearSessionCookies(c: Context, secure: boolean): void {
  deleteCookie(c, ACCESS_COOKIE, { path: "/", secure });
  deleteCookie(c, REFRESH_COOKIE, { path: REFRESH_COOKIE_PATH, secure });
}

// ── Cliente / rate limit / ator ─────────────────────────────────────────────

export function clientInfo(c: Context, hashIp: (ip: string | null) => string | null): ClientInfo {
  return { ipHash: hashIp(clientIp(c)), userAgent: c.req.header("user-agent") ?? null };
}

/** Rate limit por chave (ex.: e-mail). A chave vem só da ENTRADA (nunca do resultado), então não revela se o usuário existe. */
export function hitLimiter(c: Context, limiter: RateLimiter, key: string): Response | null {
  const decision = limiter.hit(key);
  return decision.allowed === false ? tooManyRequests(c, decision.retryAfterSeconds) : null;
}

/**
 * Limites do login (chaves só da ENTRADA): 1º por (rede do cliente, alvo) — um IP martelando uma conta esgota só o próprio orçamento —
 * e depois pelo alvo isolado (limiar mais alto, contra ataque distribuído). Assim terceiros não esgotam o login do usuário legítimo
 * com poucas requisições de IPs diferentes, e quem já está barrado por IP+alvo não consome o orçamento do alvo.
 */
export function hitLoginLimiters(
  c: Context, limiters: { loginIpEmail: RateLimiter; loginEmail: RateLimiter }, alvo: string,
): Response | null {
  const ip = networkKey(clientIp(c)) ?? "unknown";
  return hitLimiter(c, limiters.loginIpEmail, `ip-alvo:${ip}|${alvo}`) ?? hitLimiter(c, limiters.loginEmail, `alvo:${alvo}`);
}

export function authOf(c: Context): AuthContext {
  return c.get("auth") as AuthContext;
}

export async function atorDe(c: Context, atores: AtorResolver): Promise<Ator> {
  const auth = authOf(c);
  return atores.resolver({
    userId: auth.userId,
    empresaId: auth.empresaId,
    isSuperAdmin: auth.isSuperAdmin,
    permissions: (await auth.loadPermissions?.()) ?? auth.permissions,
  });
}
