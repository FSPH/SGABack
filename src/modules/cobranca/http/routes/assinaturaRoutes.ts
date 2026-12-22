/**
 * /api/admin/assinatura/*: a assinatura da PRÓPRIA empresa (estado, faturas, módulos, checkout, portal, alteração de módulos). Montado em app.ts ANTES de
 * /api/admin. O empresaId vem SEMPRE do token (authMiddleware): nada no corpo/URL escolhe a empresa. Ler: assinatura.ler ou assinatura.gerir; mudar: assinatura.gerir.
 * O super-admin (sem empresa) não tem assinatura: 403. Superfície `auth_assinatura` do gate: alcançável mesmo com a conta restrita/suspensa (para poder pagar).
 */
import type { Context } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "../../../../platform/http/bodyLimit.ts";
import authMiddleware from "../../../../platform/auth/authMiddleware.ts";
import { requireAnyPermission, requirePermission } from "../../../../platform/auth/requirePermission.ts";
import { createRateLimiter } from "../../../../platform/http/rateLimit.ts";
import { assinaturaEstadoDto, faturaDto, moduloContratavelDto, previewAlteracaoDto } from "../../application/dto.ts";
import type { CobrancaServices } from "../../application/services.ts";
import { COBRANCA_PERMISSION } from "../../domain/permissions.ts";
import type { MetodoPagamento } from "../../domain/stripeModelos.ts";
import { rateLimitByEmpresa } from "../rateLimitEmpresa.ts";
import { alterarModulosBody, alterarModulosQuery, checkoutBody } from "../schemas.ts";
import { authOf, h, parseBody } from "../support.ts";

const { ASSINATURA_LER, ASSINATURA_GERIR } = COBRANCA_PERMISSION;

export function createAssinaturaRouter(services: CobrancaServices) {
  const { assinatura } = services;
  const router = new Hono();
  router.use("*", bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.json({ error: "Corpo excede o limite", code: "PAYLOAD_TOO_LARGE" }, 413) }));
  router.use("*", authMiddleware);
  const limite = rateLimitByEmpresa(createRateLimiter({ windowMs: 60_000, max: 20 }), "assinatura");

  /** Empresa do TOKEN; sem empresa (super-admin) => null (a rota responde 403). */
  const empresaDoToken = (c: Context): number | null => authOf(c).empresaId ?? null;
  const semEmpresa = (c: Context) => c.json({ error: "Rota exclusiva de empresa", message: "Rota exclusiva de empresa" }, 403);
  const comEmpresa = (fn: (c: Context, empresaId: number) => Promise<Response>) => h(async (c) => {
    const empresaId = empresaDoToken(c);
    return empresaId === null ? semEmpresa(c) : fn(c, empresaId);
  });

  const ler = requireAnyPermission(ASSINATURA_LER, ASSINATURA_GERIR);
  const gerir = requirePermission(ASSINATURA_GERIR);

  router.get("/", ler, comEmpresa(async (c, empresaId) => c.json(assinaturaEstadoDto(await assinatura.obter(empresaId)))));

  router.get("/faturas", ler, comEmpresa(async (c, empresaId) => c.json({ items: (await assinatura.faturas(empresaId)).map(faturaDto) })));

  router.get("/modulos", ler, comEmpresa(async (c, empresaId) => c.json({ items: (await assinatura.modulos(empresaId)).map(moduloContratavelDto) })));

  router.post("/checkout", gerir, limite, comEmpresa(async (c, empresaId) => {
    const body = await parseBody<{ modulos: string[]; metodo: MetodoPagamento; email?: string }>(c, checkoutBody);
    return c.json(await assinatura.contratar(authOf(c).userId, empresaId, body));
  }));

  router.post("/portal", gerir, limite, comEmpresa(async (c, empresaId) => c.json(await assinatura.portal(empresaId))));

  router.put("/modulos", gerir, limite, comEmpresa(async (c, empresaId) => {
    const { preview } = alterarModulosQuery.parse(c.req.query());
    const body = await parseBody<{ modulos: string[] }>(c, alterarModulosBody);
    return c.json(previewAlteracaoDto(await assinatura.alterarModulos(authOf(c).userId, empresaId, { modulos: body.modulos, preview: preview === "true" })));
  }));

  return router;
}
