/**
 * Guards de rota da Chamada: composição de requirePermission/requireAnyPermission (platform) com as constantes de
 * domain/permissions.ts. Todos fail-closed (401 sem contexto, 403 sem permissão, 503 com a fonte de permissões fora).
 */
import { requireAnyOfSets, requireAnyPermission, requirePermission } from "../../../../platform/auth/requirePermission.ts";
import { CHAMADA_PERMISSION as P, type ChamadaPermission } from "../../domain/permissions.ts";

export { P as PERM, requireAnyPermission, requirePermission };

/**
 * Leitura de REFERÊNCIA (unidades, serviços, salas, totens, prioridades, painéis, fluxos): quem tem `app.acessar` +
 * `admin.referencias.ler` (telas de operação) OU a permissão específica do cadastro/dispositivo (`ownerKey`, ex.: cadastros.unidades.ler).
 * No modo barramento todo link da aplicação concede app.acessar + admin.referencias.ler (comportamento da antiga allowlist).
 */
export const requireReferenceRead = (ownerKey: ChamadaPermission) =>
  requireAnyOfSets([ownerKey], [P.APP_ACESSAR, P.ADMIN_REFERENCIAS_LER]);
