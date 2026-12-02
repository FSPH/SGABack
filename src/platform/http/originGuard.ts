import type { Context, Next } from "hono";
import { isSameHostOrigin, normalizeOrigin, parseOriginList } from "./origin.ts";

/** Host da requisição (atrás de proxy, o `x-forwarded-host` do nginx tem precedência). */
function requestHost(c: Context): string | undefined {
  return c.req.header("x-forwarded-host") ?? c.req.header("host");
}

/**
 * Origin permitida para CORS/CSRF? `CORS_ORIGINS` (CSV) lista origens extras (inclusive `null`/`file://`
 * para Electron); origem same-host é sempre aceita. Sem `CORS_ORIGINS`: em produção só same-host;
 * fora de produção (dev com proxy do Vite, que reescreve o Host) mantém o comportamento permissivo.
 */
export function isAllowedHttpOrigin(origin: string, host: string | undefined): boolean {
  if (isSameHostOrigin(origin, host)) return true;
  const list = parseOriginList(process.env.CORS_ORIGINS);
  if (list.length > 0) return list.includes(normalizeOrigin(origin));
  return process.env.NODE_ENV !== "production";
}

/** Valor para a opção `origin` do middleware `cors` do Hono. */
export function corsOrigin(origin: string, c: Context): string | null {
  return origin && isAllowedHttpOrigin(origin, requestHost(c)) ? origin : null;
}

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Proteção CSRF por Origin para rotas autenticadas por cookie (/api/admin, /api/operator):
 * mutação com header Origin fora da allowlist => 403. Sem Origin (clientes não-navegador) => aceita.
 */
export async function csrfOriginGuard(c: Context, next: Next) {
  if (MUTATING_METHODS.has(c.req.method)) {
    const origin = c.req.header("origin");
    if (origin && !isAllowedHttpOrigin(origin, requestHost(c))) {
      console.warn(`[csrf] Origin bloqueada: ${origin} ${c.req.method} ${new URL(c.req.url).pathname}`);
      return c.json({ message: "Origem não permitida" }, 403);
    }
  }
  return next();
}
