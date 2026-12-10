/**
 * Handler da Prisma Client extension de tenant (`$extends({ query: { $allModels: { $allOperations } } })`), isolado do prisma.ts para
 * ser testável sem banco. Model fora de SCOPED_MODELS passa direto; model escopado exige contexto (lança sem ele) e usa scopeArgs.
 */
import { currentEmpresaId, isUnscoped } from "./tenantContext.ts";
import { SCOPED_MODELS, scopeArgs } from "./tenantScope.ts";

export interface TenantQueryParams {
  model?: string;
  operation: string;
  args: any;
  query: (args: any) => Promise<unknown>;
}

export function createTenantQueryHandler(scoped: ReadonlySet<string> = SCOPED_MODELS) {
  return async ({ model, operation, args, query }: TenantQueryParams): Promise<unknown> => {
    if (!model || !scoped.has(model) || isUnscoped()) return query(args);
    return query(scopeArgs(model, operation, args, currentEmpresaId()));
  };
}
