/**
 * Orquestrador de autenticação: delega ao AuthProvider do modo ativo (AUTH_MODE; padrão `barramento`), grava o AuthContext
 * (`c.set("auth", ctx)`) e as chaves legadas do contexto (user, authToken, requestId, barraURL), aplica o gate de cobrança da empresa
 * (402 quando o estado de acesso não permite a superfície; super-admin nunca passa por ele) e executa o resto da cadeia
 * dentro do contexto de tenant da empresa do usuário. A lógica de cada modo vive em providers/.
 */
import type { Context, Next } from "hono";
import { getAuthProvider, registerAuthProvider, type AuthRequest, type AuthResult, type ResponseHeader } from "./authPort.ts";
import { barramentoProvider } from "./providers/barramentoProvider.ts";
import { runWithTenant, runWithoutTenant } from "../tenant/tenantContext.ts";
import { checkAccess, isBlocked } from "../billing/accessGate.ts";
import { applyBillingHeader, billingBlockedResponse } from "../billing/billingResponse.ts";
import { surfaceOf } from "../billing/surfaceOf.ts";

export { REDACTED_BODY } from "./providers/barramentoProvider.ts";

// Modo barramento sempre disponível; o modo `local` é registrado pelo módulo identidade na composição.
registerAuthProvider(barramentoProvider);

function toAuthRequest(c: Context): AuthRequest {
  return {
    method: c.req.method,
    url: c.req.url,
    header: (name) => c.req.header(name),
    bodyText: () => c.req.raw.clone().text(),
  };
}

function applyHeaders(c: Context, headers: readonly ResponseHeader[] | undefined) {
  for (const h of headers ?? []) {
    if (h.append) c.header(h.name, h.value, { append: true });
    else c.header(h.name, h.value);
  }
}

function reject(c: Context, result: Exclude<AuthResult, { kind: "ok" }>) {
  applyHeaders(c, result.headers);
  if (result.kind === "unavailable") {
    return c.json({ message: result.message ?? "Serviço de autenticação indisponível." }, 503);
  }
  return c.json({ message: result.message }, (result.status ?? 401) as any);
}

export default async function authMiddleware(c: Context, next: Next) {
  if ((c.get("authValidated") as boolean | undefined) === true) {
    return next();
  }

  let result: AuthResult;
  try {
    result = await getAuthProvider().authenticate(toAuthRequest(c));
  } catch (error) {
    console.error(`[AuthMiddleware] provider indisponível: ${error instanceof Error ? error.message : String(error)}`);
    return c.json({ message: "Serviço de autenticação indisponível." }, 503);
  }

  if (result.kind !== "ok") return reject(c, result);

  applyHeaders(c, result.headers);
  for (const [key, value] of Object.entries(result.contextVars ?? {})) c.set(key, value);
  c.set("auth", result.context);
  c.set("authValidated", true);

  // Gate de cobrança (empresa com conta bloqueada para esta superfície => 402). Super-admin (empresaId null) nunca passa por ele.
  const { empresaId } = result.context;
  if (empresaId !== null) {
    const decision = await checkAccess(empresaId, surfaceOf(c.req.method, c.req.path));
    if (isBlocked(decision)) return billingBlockedResponse(c, decision);
    applyBillingHeader(c, decision);
  }

  // Super-admin (empresaId null) roda SEM contexto de tenant: dado de negócio escopado falha fechado (TenantContextError).
  if (empresaId === null) await runWithoutTenant(() => next());
  else await runWithTenant(empresaId, () => next());

  result.afterResponse?.({ status: c.res.status });
}
