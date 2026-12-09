/**
 * /api/platform/billing/*: catálogo de módulos, preços e régua de inadimplência (super-admin). Guard único: plataforma.cobranca.gerir
 * (platformOnly: só o super-admin possui). Montado em app.ts ANTES de /api/platform da identidade. Nada aqui bloqueia o acesso de ninguém.
 */
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import authMiddleware from "../../../../platform/auth/authMiddleware.ts";
import { requirePermission } from "../../../../platform/auth/requirePermission.ts";
import { requireNumericId } from "../../../../platform/http/params.ts";
import { moduloDto, precoDto } from "../../application/dto.ts";
import type { CobrancaServices } from "../../application/services.ts";
import { COBRANCA_PERMISSION } from "../../domain/permissions.ts";
import type { ModuloInput, ModuloUpdateInput } from "../../application/CatalogoService.ts";
import type { Regua } from "../../domain/regua.ts";
import { moduloCreateBody, moduloUpdateBody, precoCreateBody, reguaBody } from "../schemas.ts";
import { authOf, h, parseBody } from "../support.ts";

export function createPlatformBillingRouter(services: CobrancaServices) {
  const { catalogo, regua } = services;
  const router = new Hono();
  router.use("*", bodyLimit({ maxSize: 32 * 1024, onError: (c) => c.json({ error: "Corpo excede o limite", code: "PAYLOAD_TOO_LARGE" }, 413) }));
  router.use("*", authMiddleware, requirePermission(COBRANCA_PERMISSION.PLATAFORMA_COBRANCA_GERIR));

  const atorId = (c: import("hono").Context) => authOf(c).userId;
  const moduloId = (c: import("hono").Context) => Number(c.req.param("id"));

  router.get("/modulos", h(async (c) => c.json({ items: (await catalogo.listar()).map(moduloDto) })));

  router.post("/modulos", h(async (c) => {
    const criado = await catalogo.criar(atorId(c), await parseBody<ModuloInput>(c, moduloCreateBody));
    return c.json(moduloDto(criado), 201);
  }));

  router.put("/modulos/:id", requireNumericId, h(async (c) => {
    const atualizado = await catalogo.atualizar(atorId(c), moduloId(c), await parseBody<ModuloUpdateInput>(c, moduloUpdateBody));
    return c.json(moduloDto(atualizado));
  }));

  router.get("/modulos/:id/precos", requireNumericId, h(async (c) => c.json({ items: (await catalogo.listarPrecos(moduloId(c))).map(precoDto) })));

  router.post("/modulos/:id/precos", requireNumericId, h(async (c) => {
    const criado = await catalogo.novoPreco(atorId(c), moduloId(c), await parseBody<{ amountCents: number; motivo: string | null }>(c, precoCreateBody));
    return c.json(precoDto(criado), 201);
  }));

  router.get("/regua", h(async (c) => c.json(await regua.obterGlobal())));

  router.put("/regua", h(async (c) => c.json(await regua.atualizarGlobal(atorId(c), await parseBody<Regua & { motivo: string | null }>(c, reguaBody)))));

  return router;
}
