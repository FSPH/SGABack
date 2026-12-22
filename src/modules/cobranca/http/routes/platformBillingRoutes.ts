/**
 * /api/platform/billing/*: catálogo de módulos (+ sincronização com o Stripe), preços, régua de inadimplência, contas e reconciliação (super-admin). Guard único: plataforma.cobranca.gerir
 * (platformOnly: só o super-admin possui). Montado em app.ts ANTES de /api/platform da identidade. Nada aqui bloqueia o acesso de ninguém.
 */
import { Hono } from "hono";
import { bodyLimit } from "../../../../platform/http/bodyLimit.ts";
import authMiddleware from "../../../../platform/auth/authMiddleware.ts";
import { requirePermission } from "../../../../platform/auth/requirePermission.ts";
import { requireNumericId } from "../../../../platform/http/params.ts";
import { contaDto, moduloDto, precoDto } from "../../application/dto.ts";
import type { CobrancaServices } from "../../application/services.ts";
import { COBRANCA_PERMISSION } from "../../domain/permissions.ts";
import type { ModuloInput, ModuloUpdateInput } from "../../application/CatalogoService.ts";
import type { Regua, ReguaParcial } from "../../domain/regua.ts";
import { contasQuery, isencaoBody, moduloCreateBody, moduloUpdateBody, motivoBody, precoCreateBody, reguaBody, reguaOverrideBody, trialBody } from "../schemas.ts";
import { authOf, h, parseBody } from "../support.ts";

export function createPlatformBillingRouter(services: CobrancaServices) {
  const { catalogo, regua, contas, reconciliacao } = services;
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

  router.post("/modulos/:id/sincronizar", requireNumericId, h(async (c) => c.json(moduloDto(await catalogo.sincronizar(atorId(c), moduloId(c))))));

  router.get("/regua", h(async (c) => c.json(await regua.obterGlobal())));

  router.put("/regua", h(async (c) => c.json(await regua.atualizarGlobal(atorId(c), await parseBody<Regua & { motivo: string | null }>(c, reguaBody)))));

  // ── Contas por empresa: estado de acesso, isenção, trial, override da régua ──
  router.get("/empresas", h(async (c) => {
    const q = contasQuery.parse(c.req.query());
    const lista = await contas.listar({ estado: q.estado, isenta: q.isenta === undefined ? undefined : q.isenta === "true", busca: q.busca });
    return c.json({ items: lista.map(contaDto) });
  }));

  router.get("/empresas/:id", requireNumericId, h(async (c) => {
    const { conta, reguaEfetiva, reguaOverride } = await contas.obter(moduloId(c));
    return c.json({ ...contaDto(conta), reguaEfetiva, reguaOverride });
  }));

  router.put("/empresas/:id/isencao", requireNumericId, h(async (c) => {
    const r = await contas.definirIsencao(atorId(c), moduloId(c), await parseBody<{ exempt: boolean; motivo: string | null }>(c, isencaoBody));
    return c.json({ accessState: r.conta.accessState, estadoAnterior: r.estadoAnterior });
  }));

  router.put("/empresas/:id/trial", requireNumericId, h(async (c) => {
    const body = await parseBody<{ trialEndsAt: string; motivo: string | null }>(c, trialBody);
    const r = await contas.definirTrial(atorId(c), moduloId(c), { trialEndsAt: new Date(body.trialEndsAt), motivo: body.motivo });
    return c.json({ accessState: r.conta.accessState, estadoAnterior: r.estadoAnterior });
  }));

  router.post("/empresas/:id/reavaliar", requireNumericId, h(async (c) => {
    const r = await contas.reavaliar(atorId(c), moduloId(c));
    return c.json({ accessState: r.conta.accessState, estadoAnterior: r.estadoAnterior, mudou: r.mudou, diasDeAtraso: r.avaliacao.diasDeAtraso, motivo: r.avaliacao.motivo });
  }));

  router.post("/empresas/:id/reconciliar", requireNumericId, h(async (c) => c.json(await reconciliacao.reconciliar(atorId(c), moduloId(c)))));

  router.get("/empresas/:id/regua", requireNumericId, h(async (c) => c.json({ override: await regua.obterOverride(moduloId(c)) })));

  router.put("/empresas/:id/regua", requireNumericId, h(async (c) => c.json(await regua.definirOverride(atorId(c), moduloId(c), await parseBody<ReguaParcial & { motivo: string | null }>(c, reguaOverrideBody)))));

  router.delete("/empresas/:id/regua", requireNumericId, h(async (c) => {
    await regua.removerOverride(atorId(c), moduloId(c), (await parseBody<{ motivo: string | null }>(c, motivoBody)).motivo);
    return c.body(null, 204);
  }));

  return router;
}
