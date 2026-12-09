/**
 * Guards de rota da Captação: composição de requirePermission/requireAnyPermission (platform) com as constantes de
 * domain/permissions.ts. Todos fail-closed (401 sem contexto, 403 sem permissão, 503 com a fonte de permissões fora).
 * O nível de acesso (gestão x atendimento) é DERIVADO das permissões do chamador, nunca de um link: `captacaoLevel` no contexto.
 */
import type { Context, Next } from "hono";
import { hasPermission, requireAnyPermission, requirePermission } from "../../../../platform/auth/requirePermission.ts";
import {
  CAPTACAO_MANAGEMENT_PERMISSIONS,
  CAPTACAO_PERMISSION as P,
  type CaptacaoLevel,
} from "../../domain/permissions.ts";

export { P as PERM, requireAnyPermission, requirePermission };

/** Acesso mínimo ao módulo: qualquer permissão da Captação (atendimento inclusive). */
export const requireCaptacaoAccess = requireAnyPermission(P.ATENDIMENTO, ...CAPTACAO_MANAGEMENT_PERMISSIONS);

/** Alguma permissão de gestão (leituras de referência: lista de agendas). */
export const requireManagementAny = requireAnyPermission(...CAPTACAO_MANAGEMENT_PERMISSIONS);

/** Grava em `captacaoLevel` o nível do chamador (gestão se tem alguma permissão de gestão; senão atendimento). Após o guard de acesso. */
export async function captacaoLevelMiddleware(c: Context, next: Next) {
  const grants = await Promise.all(CAPTACAO_MANAGEMENT_PERMISSIONS.map((key) => hasPermission(c, key)));
  const level: CaptacaoLevel = grants.some(Boolean) ? "gestao" : "atendimento";
  c.set("captacaoLevel", level);
  await next();
}
