/**
 * /api/platform/*: gestão de empresas operadoras e login do super-admin. O super-admin NÃO tem permissões de negócio: aqui ele só
 * enxerga/gere empresas, o teto de permissões, os papéis e os usuários de cada empresa (para criar o primeiro acesso). Guard único:
 * plataforma.empresas.gerir (que só o super-admin possui). O empresaId vem do path, validado.
 */
import { Hono } from "hono";
import { bodyLimit } from "../../../../platform/http/bodyLimit.ts";
import authMiddleware from "../../../../platform/auth/authMiddleware.ts";
import { requirePermission } from "../../../../platform/auth/requirePermission.ts";
import { requireNumericParam } from "../../../../platform/http/params.ts";
import { rateLimitByIp, type RateLimiter } from "../../../../platform/http/rateLimit.ts";
import { auditoriaDto } from "../../application/dto.ts";
import type { IdentidadeServices } from "../../application/services.ts";
import { IdentidadeError } from "../../domain/errors.ts";
import { IDENTIDADE_PERMISSION as P } from "../../domain/permissions.ts";
import { normalizeEmail } from "../../domain/valueObjects.ts";
import { auditoriaQuery, empresaCreateBody, empresaTetoBody, empresaUpdateBody, platformLoginBody } from "../schemas.ts";
import { atorDe, authOf, clearSessionCookies, clientInfo, h, hitLoginLimiters, pageQuery, parseBody, requireLocalMode, setSessionCookies } from "../support.ts";
import { mountRoleRoutes } from "./roleRoutes.ts";
import { mountUsuarioRoutes, type Escopo } from "./usuarioRoutes.ts";

export interface PlatformRoutesDeps {
  readonly services: IdentidadeServices;
  readonly hashIp: (ip: string | null) => string | null;
  readonly secureCookies: boolean;
  readonly limiters: { loginIp: RateLimiter; loginIpEmail: RateLimiter; loginEmail: RateLimiter };
}

export function createPlatformRouter(deps: PlatformRoutesDeps) {
  const { services, hashIp, secureCookies, limiters } = deps;
  const router = new Hono<any>();
  router.use("*", requireLocalMode);
  router.use("*", bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: "Corpo excede o limite", code: "PAYLOAD_TOO_LARGE" }, 413) }));

  // Público (rate limit por IP e por e-mail), declarado ANTES do guard abaixo.
  router.post("/auth/login", rateLimitByIp(limiters.loginIp, "platform-login"), h(async (c) => {
    const body = await parseBody(c, platformLoginBody).catch(() => {
      throw new IdentidadeError("validation", "VALIDATION", "Dados inválidos");
    });
    const limited = hitLoginLimiters(c, limiters, `login:${normalizeEmail(body.email) ?? "?"}`);
    if (limited) return limited;
    try {
      const { tokens, me } = await services.login.login({ scope: { kind: "plataforma" }, email: body.email, senha: body.senha, ...clientInfo(c, hashIp) });
      setSessionCookies(c, tokens, secureCookies);
      return c.json(me);
    } catch (e) {
      if (e instanceof IdentidadeError && e.kind === "unauthenticated") clearSessionCookies(c, secureCookies);
      throw e;
    }
  }));

  router.use("*", authMiddleware, requirePermission(P.PLATAFORMA_EMPRESAS_GERIR));

  router.get("/permissoes", h(async (c) => c.json({ modulos: services.catalogo.listar({ incluirPlatformOnly: true }) })));

  // Trilha da PLATAFORMA (login/bloqueio/desbloqueio do super-admin: eventos sem empresa).
  router.get("/auditoria", h(async (c) => {
    const q = pageQuery.merge(auditoriaQuery).parse(c.req.query()) as { page: number; pageSize: number; event?: string };
    const { items, total } = await services.auditoria.listar(null, q);
    return c.json({ items: items.map(auditoriaDto), total, page: q.page, pageSize: q.pageSize });
  }));

  router.get("/empresas", h(async (c) => c.json({ items: await services.empresas.listar() })));

  router.post("/empresas", h(async (c) => {
    const body = await parseBody(c, empresaCreateBody);
    return c.json(await services.empresas.criar(authOf(c).userId, body), 201);
  }));

  const idGuard = requireNumericParam("empresaId");
  const empresaId = (c: import("hono").Context) => Number(c.req.param("empresaId"));

  router.get("/empresas/:empresaId", idGuard, h(async (c) => c.json(await services.empresas.obter(empresaId(c)))));

  router.on(["PUT", "PATCH"], "/empresas/:empresaId", idGuard, h(async (c) =>
    c.json(await services.empresas.atualizar(authOf(c).userId, empresaId(c), await parseBody(c, empresaUpdateBody)))));

  router.put("/empresas/:empresaId/teto", idGuard, h(async (c) => {
    const { permissoes } = await parseBody(c, empresaTetoBody);
    return c.json(await services.empresas.definirTeto(authOf(c).userId, empresaId(c), permissoes));
  }));

  // Papéis e usuários da empresa do path (o super-admin cria os papéis e o primeiro acesso de cada empresa).
  const escopo = async (c: import("hono").Context): Promise<Escopo> => {
    const id = empresaId(c);
    await services.empresas.obter(id); // 404 se a empresa não existe
    return { ator: await atorDe(c, services.atores), empresaId: id };
  };
  mountRoleRoutes(router, services, { base: "/empresas/:empresaId/roles", read: [idGuard], write: [idGuard], escopo });
  mountUsuarioRoutes(router, services, { base: "/empresas/:empresaId/usuarios", read: [idGuard], write: [idGuard], escopo });

  return router;
}
