import type { MiddlewareHandler } from "hono";
import { tooManyRequests, type RateLimiter } from "../../../platform/http/rateLimit.ts";
import { authOf } from "./support.ts";

/** Rate limit por empresa do token (Stripe é pago em latência e cota: checkout/portal/alteração não precisam de mais que algumas por minuto). */
export function rateLimitByEmpresa(limiter: RateLimiter, prefix: string): MiddlewareHandler {
  return async (c, next) => {
    const auth = authOf(c);
    const decision = limiter.hit(`${prefix}:${auth?.empresaId ?? "x"}:${auth?.userId ?? "x"}`);
    if (decision.allowed === false) return tooManyRequests(c, decision.retryAfterSeconds);
    return next();
  };
}
