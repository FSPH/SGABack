/**
 * Guards LEGADOS do modo barramento (ainda usados pelas rotas; saem quando as rotas migrarem para requirePermission.ts, fatias 3-5).
 * A leitura dos links do barramento vive em providers/barramentoPermissions.ts (re-exportada aqui) e as respostas 401/403/503 são
 * as de requirePermission.ts (`deny`): um só formato.
 */
import type { Context, Next } from "hono";
import { hasAppAccess, isAdminUser, type AdminCheck } from "./providers/barramentoPermissions.ts";
import { getUserIdFromUser } from "./operatorId.ts";
import { deny } from "./requirePermission.ts";

export {
  ADMIN_ROUTES,
  APP_ID,
  BarramentoUnavailableError,
  clearAdminCache,
  decodeJwtPayload,
  extractGroupIds,
  hasAnyRoute,
  hasAppAccess,
  isAdminUser,
} from "./providers/barramentoPermissions.ts";
export type { AdminCheck } from "./providers/barramentoPermissions.ts";

type Json = any;

export type Check<R extends AdminCheck = AdminCheck> = (token: string, user: Json, userAgent?: string) => Promise<R>;

/**
 * Cria um middleware fail-closed a partir de um `check` (após o authMiddleware): sem token 401, barramento fora 503,
 * negado 403. `onAllow` recebe o resultado concedido (ex.: um módulo grava o próprio nível de acesso no contexto).
 */
export function guard<R extends AdminCheck>(
  label: string,
  check: Check<R>,
  deniedMessage: string,
  onAllow?: (c: Context, result: R) => void,
) {
  return async (c: Context, next: Next) => {
    const token = c.get("authToken") as string | undefined;
    if (!token) return deny.unauthenticated(c);
    const user = c.get("user") as Json;

    let result: R;
    try {
      result = await check(token, user, c.req.header("user-agent") || undefined);
    } catch (e) {
      return deny.unavailable(c, label, e);
    }

    if (!result.admin) return deny.forbidden(c, label, deniedMessage, getUserIdFromUser(user), result.reason);
    onAllow?.(c, result);
    return next();
  };
}

/** Middleware: exige administrador. Deve vir após o authMiddleware. */
const requireAdmin = guard("requireAdmin", isAdminUser, "Acesso restrito a administradores");
export default requireAdmin;

/** Middleware: exige acesso à aplicação (link da APP_ID em algum grupo). Após o authMiddleware. */
export const requireAppAccess = guard("requireAppAccess", hasAppAccess, "Sem acesso a esta aplicação");
