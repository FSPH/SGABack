import type { Context, Hono, MiddlewareHandler } from "hono";
import { requireNumericParam } from "../../../../platform/http/params.ts";
import type { Ator } from "../../application/ator.ts";
import type { IdentidadeServices } from "../../application/services.ts";
import { redefinirSenhaBody, usuarioCreateBody, usuarioListQuery, usuarioUpdateBody } from "../schemas.ts";
import { h, pageQuery, parseBody } from "../support.ts";

export interface Escopo {
  readonly ator: Ator;
  /** Empresa-alvo: do TOKEN no escopo da empresa, do path (validado) no escopo da plataforma. Nunca do corpo. */
  readonly empresaId: number;
}

/**
 * Rotas de usuários de UMA empresa, montadas pelo escopo que as chama (admin da empresa ou plataforma). O guard de permissão e a
 * origem do empresaId vêm do chamador; as regras (anti-escalonamento, último admin, isolamento) ficam no UsuarioAdminService.
 */
export function mountUsuarioRoutes(
  router: Hono<any>,
  services: IdentidadeServices,
  opts: { base: string; read: MiddlewareHandler[]; write: MiddlewareHandler[]; escopo: (c: Context) => Promise<Escopo> },
): void {
  const { base, read, write, escopo } = opts;
  const svc = services.usuarios;
  const id = (c: Context) => Number(c.req.param("id"));
  const idGuard = requireNumericParam("id");
  // Hono não tipa bem `on(..., ...arrayDeGuards, handler)`: o encadeamento (guards + handler) é montado aqui.
  const route = (method: string, path: string, ...handlers: any[]) => (router as any).on(method, path, ...handlers);
  /** Caminho relativo à base (base "/" = raiz do router montado). */
  const p = (rest: string) => (base === "/" ? rest || "/" : `${base}${rest}`);

  route("GET", p(""), ...read, h(async (c) => {
    const { empresaId } = await escopo(c);
    const q = pageQuery.merge(usuarioListQuery).parse(c.req.query());
    const { items, total } = await svc.listar(empresaId, { busca: q.busca, page: q.page, pageSize: q.pageSize });
    return c.json({ items, total, page: q.page, pageSize: q.pageSize });
  }));

  route("POST", p(""), ...write, h(async (c) => {
    const { ator, empresaId } = await escopo(c);
    return c.json(await svc.criar(ator, empresaId, await parseBody(c, usuarioCreateBody)), 201);
  }));

  router.on(["GET"], p("/:id"), idGuard, ...read, h(async (c) => {
    const { empresaId } = await escopo(c);
    return c.json(await svc.obter(empresaId, id(c)));
  }));

  router.on(["PUT", "PATCH"], p("/:id"), idGuard, ...write, h(async (c) => {
    const { ator, empresaId } = await escopo(c);
    return c.json(await svc.atualizar(ator, empresaId, id(c), await parseBody(c, usuarioUpdateBody)));
  }));

  const acoes: Array<[string, "desativar" | "ativar" | "desbloquear"]> = [["desativar", "desativar"], ["ativar", "ativar"], ["desbloquear", "desbloquear"]];
  for (const [path, metodo] of acoes) {
    router.on(["POST"], p(`/:id/${path}`), idGuard, ...write, h(async (c) => {
      const { ator, empresaId } = await escopo(c);
      return c.json(await svc[metodo](ator, empresaId, id(c)));
    }));
  }

  router.on(["POST"], p(`/:id/redefinir-senha`), idGuard, ...write, h(async (c) => {
    const { ator, empresaId } = await escopo(c);
    const { novaSenha } = await parseBody(c, redefinirSenhaBody);
    return c.json(await svc.redefinirSenha(ator, empresaId, id(c), novaSenha));
  }));
}
