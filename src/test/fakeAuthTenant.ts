/**
 * Variante do fakeAuthMiddleware para testes com Postgres real: além do `auth`, abre runWithTenant(empresa) com o header `x-empresa`
 * (como o authMiddleware real faz com a empresa do AuthContext). Sem o header, segue sem contexto de tenant.
 */
import type { Context, Next } from "hono";
import { runWithTenant } from "../platform/tenant/tenantContext.ts";
import { fakeAuthMiddleware } from "./fakeAuth.ts";

export async function fakeAuthWithTenant(c: Context, next: Next) {
  const empresa = Number(c.req.header("x-empresa"));
  return fakeAuthMiddleware(c, async () => {
    if (Number.isInteger(empresa) && empresa > 0) await runWithTenant(empresa, () => next());
    else await next();
  });
}
