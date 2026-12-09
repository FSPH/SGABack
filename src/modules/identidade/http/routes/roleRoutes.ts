import type { Context, Hono, MiddlewareHandler } from "hono";
import { requireNumericParam } from "../../../../platform/http/params.ts";
import type { IdentidadeServices } from "../../application/services.ts";
import { roleCloneBody, roleCreateBody, roleUpdateBody } from "../schemas.ts";
import { h, parseBody } from "../support.ts";
import type { Escopo } from "./usuarioRoutes.ts";

/** Rotas de papéis de UMA empresa (mesmo mecanismo de escopo de mountUsuarioRoutes). */
export function mountRoleRoutes(
  router: Hono<any>,
  services: IdentidadeServices,
  opts: { base: string; read: MiddlewareHandler[]; write: MiddlewareHandler[]; escopo: (c: Context) => Promise<Escopo> },
): void {
  const { base, read, write, escopo } = opts;
  const svc = services.roles;
  const id = (c: Context) => Number(c.req.param("id"));
  const idGuard = requireNumericParam("id");
  // Hono não tipa bem `on(..., ...arrayDeGuards, handler)`: o encadeamento (guards + handler) é montado aqui.
  const route = (method: string, path: string, ...handlers: any[]) => (router as any).on(method, path, ...handlers);
  /** Caminho relativo à base (base "/" = raiz do router montado). */
  const p = (rest: string) => (base === "/" ? rest || "/" : `${base}${rest}`);

  route("GET", p(""), ...read, h(async (c) => c.json({ items: await svc.listar((await escopo(c)).empresaId) })));

  route("POST", p(""), ...write, h(async (c) => {
    const { ator, empresaId } = await escopo(c);
    return c.json(await svc.criar(ator, empresaId, await parseBody(c, roleCreateBody)), 201);
  }));

  router.on(["GET"], p("/:id"), idGuard, ...read, h(async (c) => c.json(await svc.obter((await escopo(c)).empresaId, id(c)))));

  router.on(["PUT", "PATCH"], p("/:id"), idGuard, ...write, h(async (c) => {
    const { ator, empresaId } = await escopo(c);
    return c.json(await svc.atualizar(ator, empresaId, id(c), await parseBody(c, roleUpdateBody)));
  }));

  router.on(["DELETE"], p("/:id"), idGuard, ...write, h(async (c) => {
    const { ator, empresaId } = await escopo(c);
    await svc.excluir(ator, empresaId, id(c));
    return c.json({ ok: true });
  }));

  router.on(["POST"], p(`/:id/clonar`), idGuard, ...write, h(async (c) => {
    const { ator, empresaId } = await escopo(c);
    const body = await parseBody(c, roleCloneBody.default({}));
    return c.json(await svc.clonar(ator, empresaId, id(c), body.nome), 201);
  }));
}
