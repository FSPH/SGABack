import type { Context, MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { normalizeOrigin, parseOriginList } from "./origin.ts";
import { corsOrigin } from "./originGuard.ts";

/** Prefixo das rotas públicas (sem cookie, sem auth): CORS próprio, nunca com credentials. */
export const PUBLIC_API_PREFIX = "/api/public/";

/**
 * Origin permitida nas rotas públicas: só as de CAPTACAO_PUBLIC_ORIGINS (CSV; o site da instituição).
 * Sem a env: em produção nenhuma (fail-closed); fora de produção qualquer uma (dev local).
 * Same-host NÃO é implícito aqui: o site público não é servido pelo SGA.
 */
export function isAllowedPublicOrigin(origin: string): boolean {
  const list = parseOriginList(process.env.CAPTACAO_PUBLIC_ORIGINS);
  if (list.length > 0) return list.includes(normalizeOrigin(origin));
  return process.env.NODE_ENV !== "production";
}

export function publicCorsOrigin(origin: string): string | null {
  return origin && isAllowedPublicOrigin(origin) ? origin : null;
}

export const publicCors: MiddlewareHandler = cors({
  origin: publicCorsOrigin,
  credentials: false,
  allowMethods: ["GET", "POST", "OPTIONS"],
  allowHeaders: ["Content-Type"],
  maxAge: 600,
});

/** CORS das rotas autenticadas por cookie (comportamento original: allowlist CORS_ORIGINS + credentials). */
const appCors: MiddlewareHandler = cors({ origin: corsOrigin, credentials: true });

const isPublicPath = (c: Context) => c.req.path.startsWith(PUBLIC_API_PREFIX);

/** CORS de /api/*: rotas públicas usam `publicCors`; o resto mantém o CORS com credentials. */
export const apiCors: MiddlewareHandler = (c, next) => (isPublicPath(c) ? publicCors(c, next) : appCors(c, next));
