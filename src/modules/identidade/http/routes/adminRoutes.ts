/**
 * Rotas administrativas da EMPRESA do usuário autenticado: /api/admin/{usuarios,roles,permissoes,auditoria}. O empresaId vem do token
 * (nunca do cliente). Cada router é montado em app.ts ANTES de /api/admin (que tem a própria cadeia de auth da Chamada).
 * Guards por permissão do catálogo; o super-admin (sem empresa e sem permissões de negócio) leva 403.
 */
import { Hono } from "hono";
import authMiddleware from "../../../../platform/auth/authMiddleware.ts";
import { requireAnyPermission, requirePermission } from "../../../../platform/auth/requirePermission.ts";
import { auditoriaDto } from "../../application/dto.ts";
import type { IdentidadeServices } from "../../application/services.ts";
import { identidadeError } from "../../domain/errors.ts";
import { IDENTIDADE_PERMISSION as P } from "../../domain/permissions.ts";
import { auditoriaQuery } from "../schemas.ts";
import { atorDe, authOf, h, pageQuery, requireLocalMode } from "../support.ts";
import { mountRoleRoutes } from "./roleRoutes.ts";
import { mountUsuarioRoutes, type Escopo } from "./usuarioRoutes.ts";

function newRouter() {
  const router = new Hono<any>();
  router.use("*", requireLocalMode);
  router.use("*", authMiddleware);
  return router;
}

function escopoDaEmpresa(services: IdentidadeServices) {
  return async (c: import("hono").Context): Promise<Escopo> => {
    const empresaId = authOf(c).empresaId;
    if (empresaId === null) throw identidadeError.forbidden();
    return { ator: await atorDe(c, services.atores), empresaId };
  };
}

export function createAdminUsuariosRouter(services: IdentidadeServices) {
  const router = newRouter();
  mountUsuarioRoutes(router, services, { base: "/", read: [requirePermission(P.USUARIOS_LER)], write: [requirePermission(P.USUARIOS_GERIR)], escopo: escopoDaEmpresa(services) });
  return router;
}

export function createAdminRolesRouter(services: IdentidadeServices) {
  const router = newRouter();
  mountRoleRoutes(router, services, { base: "/", read: [requirePermission(P.PAPEIS_LER)], write: [requirePermission(P.PAPEIS_GERIR)], escopo: escopoDaEmpresa(services) });
  return router;
}

/** Catálogo agrupado por módulo para a tela de papéis; `concedivel` marca o que o ator pode conceder. */
export function createAdminPermissoesRouter(services: IdentidadeServices) {
  const router = newRouter();
  router.get("/", requireAnyPermission(P.PAPEIS_LER, P.PAPEIS_GERIR, P.USUARIOS_LER, P.USUARIOS_GERIR), h(async (c) => {
    const ator = await atorDe(c, services.atores);
    return c.json({ modulos: services.catalogo.listar({ incluirPlatformOnly: false, concedivel: ator.permissions }) });
  }));
  return router;
}

export function createAdminAuditoriaRouter(services: IdentidadeServices) {
  const router = newRouter();
  router.get("/", requirePermission(P.AUDITORIA_LER), h(async (c) => {
    const { empresaId } = await escopoDaEmpresa(services)(c);
    const q = pageQuery.merge(auditoriaQuery).parse(c.req.query()) as { page: number; pageSize: number; event?: string };
    const { items, total } = await services.auditoria.listar(empresaId, q);
    return c.json({ items: items.map(auditoriaDto), total, page: q.page, pageSize: q.pageSize });
  }));
  return router;
}
