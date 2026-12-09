/**
 * Utilidades compartilhadas pelos serviços administrativos (usuários e papéis): carga da empresa, contexto de concessão
 * (anti-escalonamento) e validação de chaves. Sempre com o empresaId explícito.
 */
import { identidadeError } from "../domain/errors.ts";
import { expandImplications } from "../domain/effectivePermissions.ts";
import { assertCanGrant, type CeilingContext } from "../domain/privilegeCeiling.ts";
import type { Ator } from "./ator.ts";
import type { EmpresaRecord, PermissionCatalogPort, Repos } from "./ports.ts";

export async function carregarEmpresa(repos: Repos, empresaId: number): Promise<EmpresaRecord> {
  const empresa = await repos.empresas.findById(empresaId);
  if (!empresa) throw identidadeError.notFound("Empresa não encontrada");
  return empresa;
}

export function contextoDeConcessao(catalog: PermissionCatalogPort, empresa: EmpresaRecord, ator: Ator): CeilingContext {
  return {
    catalog: catalog.list(),
    teto: empresa.permissoesTeto,
    actorPermissions: ator.permissions,
    actorIsSuperAdmin: ator.isSuperAdmin,
  };
}

/** Só as chaves ADICIONADAS precisam ser concedíveis pelo ator (remover privilégio nunca é escalonamento). */
export function assertCanGrantAdded(added: Iterable<string>, ctx: CeilingContext): void {
  assertCanGrant(added, ctx);
}

/**
 * Denies REMOVIDOS reativam a permissão (que papéis/grants do usuário ainda concedem): contam como concessão. Só as chaves reativáveis
 * (dentro do teto da empresa) exigem que o ator as possua; resíduo fora do teto continua inócuo e pode ser limpo.
 */
export function assertCanLiftDenies(removed: Iterable<string>, ctx: CeilingContext, catalog: PermissionCatalogPort): void {
  const catalogKeys = new Set(catalog.list().map((c) => c.key));
  const teto = expandImplications(ctx.teto, catalogKeys);
  assertCanGrant([...removed].filter((k) => catalogKeys.has(k) && teto.has(k)), ctx);
}

/** Denies só reduzem acesso: precisam existir no catálogo (422), sem exigir que o ator possua a chave. */
export function assertKnownKeys(keys: Iterable<string>, catalog: PermissionCatalogPort): void {
  const known = new Set(catalog.list().map((c) => c.key));
  const unknown = [...keys].filter((k) => !known.has(k));
  if (unknown.length > 0) throw identidadeError.invalid("UNKNOWN_PERMISSION", `Permissão fora do catálogo: ${unknown.join(", ")}`);
}

export const diff = <T>(next: readonly T[], current: readonly T[]) => ({
  added: next.filter((x) => !current.includes(x)),
  removed: current.filter((x) => !next.includes(x)),
});

export const unique = <T>(list: readonly T[] | undefined): T[] => [...new Set(list ?? [])];
