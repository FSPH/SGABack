/**
 * /api/auth/*: login, refresh, logout, trocar-senha, me. Cookies httpOnly (sga_at em /, sga_rt em /api/auth), sem tokens no corpo.
 * Login unificado: só e-mail+senha (a empresa é reconhecida pelo e-mail; super-admin entra aqui também). Erros de login são genéricos e idênticos (inexistente/senha errada/bloqueado); rate limit por IP e por e-mail.
 */
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { bodyLimit } from "../../../../platform/http/bodyLimit.ts";
import authMiddleware from "../../../../platform/auth/authMiddleware.ts";
import { rateLimitByIp, type RateLimiter } from "../../../../platform/http/rateLimit.ts";
import type { IdentidadeServices } from "../../application/services.ts";
import { IdentidadeError } from "../../domain/errors.ts";
import { REFRESH_COOKIE } from "../../domain/sessionCookies.ts";
import { normalizeEmail } from "../../domain/valueObjects.ts";
import { loginBody, trocarSenhaBody } from "../schemas.ts";
import { authOf, clearSessionCookies, clientInfo, h, hitLimiter, hitLoginLimiters, parseBody, requireLocalMode, setSessionCookies } from "../support.ts";

export interface AuthRoutesDeps {
  readonly services: IdentidadeServices;
  readonly hashIp: (ip: string | null) => string | null;
  readonly secureCookies: boolean;
  readonly limiters: { loginIp: RateLimiter; loginIpEmail: RateLimiter; loginEmail: RateLimiter; refreshIp: RateLimiter; trocarSenha: RateLimiter };
}

export function createAuthRouter(deps: AuthRoutesDeps) {
  const { services, hashIp, secureCookies, limiters } = deps;
  const router = new Hono<any>();
  router.use("*", requireLocalMode);
  router.use("*", bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.json({ error: "Corpo excede o limite", code: "PAYLOAD_TOO_LARGE" }, 413) }));

  router.post("/login", rateLimitByIp(limiters.loginIp, "auth-login"), h(async (c) => {
    const body = await parseBody(c, loginBody).catch(() => {
      throw new IdentidadeError("validation", "VALIDATION", "Dados inválidos");
    });
    // Rate limit por IP e por E-MAIL (o slug legado não entra na chave: variá-lo não pode driblar o limite). Mesmo bucket da rota de plataforma.
    const alvo = `login:${normalizeEmail(body.email) ?? "?"}`;
    const limited = hitLoginLimiters(c, limiters, alvo);
    if (limited) return limited;
    try {
      const { tokens, me } = await services.login.login({ scope: { kind: "unificado", slug: body.empresa ?? body.slug }, email: body.email, senha: body.senha, ...clientInfo(c, hashIp) });
      setSessionCookies(c, tokens, secureCookies);
      return c.json(me);
    } catch (e) {
      if (e instanceof IdentidadeError && e.kind === "unauthenticated") clearSessionCookies(c, secureCookies);
      throw e;
    }
  }));

  router.post("/refresh", rateLimitByIp(limiters.refreshIp, "auth-refresh"), h(async (c) => {
    const token = getCookie(c, REFRESH_COOKIE);
    try {
      if (!token) throw new IdentidadeError("unauthenticated", "INVALID_SESSION", "Sessão inválida ou expirada");
      const tokens = await services.refresh.refresh(token, clientInfo(c, hashIp));
      setSessionCookies(c, tokens, secureCookies);
      return c.json({ ok: true });
    } catch (e) {
      if (e instanceof IdentidadeError && e.kind === "unauthenticated") clearSessionCookies(c, secureCookies);
      throw e;
    }
  }));

  router.post("/logout", h(async (c) => {
    await services.logout.logout(getCookie(c, REFRESH_COOKIE), clientInfo(c, hashIp).ipHash);
    clearSessionCookies(c, secureCookies);
    return c.json({ ok: true });
  }));

  router.get("/me", authMiddleware, h(async (c) => {
    const auth = authOf(c);
    return c.json(await services.me.obter(auth.userId as number, auth.empresaId));
  }));

  router.post("/trocar-senha", authMiddleware, h(async (c) => {
    const auth = authOf(c);
    const limited = hitLimiter(c, limiters.trocarSenha, `trocar:${auth.userId}`);
    if (limited) return limited;
    const body = await parseBody(c, trocarSenhaBody);
    const { tokens, me } = await services.trocarSenha.trocar(auth.userId as number, auth.empresaId, body.senhaAtual, body.novaSenha, clientInfo(c, hashIp));
    setSessionCookies(c, tokens, secureCookies);
    return c.json(me);
  }));

  return router;
}
