/**
 * Anti-escalonamento (puro): o ator só concede o que ele mesmo tem E está dentro do teto da empresa.
 *  - chave fora do catálogo => 422 (invalid);
 *  - platformOnly (plataforma.empresas.gerir) nunca é atribuível a empresa => 403;
 *  - fora do teto da empresa ou que o ator não possui => 403 (nada é gravado: a checagem precede qualquer escrita).
 * O super-admin não tem permissões de empresa: dentro do escopo de uma empresa ele concede QUALQUER chave do catálogo
 * (não platformOnly) que esteja no teto dela.
 */
import { expandImplications, type CatalogEntry } from "./effectivePermissions.ts";
import { identidadeError } from "./errors.ts";

export interface CeilingContext {
  readonly catalog: readonly CatalogEntry[];
  /** Teto da empresa alvo (chaves). */
  readonly teto: Iterable<string>;
  /** Permissões efetivas do ator (ignoradas se actorIsSuperAdmin). */
  readonly actorPermissions: ReadonlySet<string>;
  readonly actorIsSuperAdmin: boolean;
}

/** Valida cada chave do catálogo (422) e que o ator pode concedê-la (403). Lança no primeiro problema. */
export function assertCanGrant(keys: Iterable<string>, ctx: CeilingContext): void {
  const list = [...new Set(keys)];
  const byKey = new Map(ctx.catalog.map((c) => [c.key, c] as const));
  const unknown = list.filter((k) => !byKey.has(k));
  if (unknown.length > 0) {
    throw identidadeError.invalid("UNKNOWN_PERMISSION", `Permissão fora do catálogo: ${unknown.join(", ")}`);
  }
  const platform = list.filter((k) => byKey.get(k)?.platformOnly);
  if (platform.length > 0) {
    throw identidadeError.forbidden(`Permissão restrita à plataforma: ${platform.join(", ")}`, "PLATFORM_ONLY_PERMISSION");
  }
  const catalogKeys = new Set(byKey.keys());
  const teto = expandImplications(ctx.teto, catalogKeys);
  const outside = list.filter((k) => !teto.has(k));
  if (outside.length > 0) {
    throw identidadeError.forbidden(`Fora do teto de permissões da empresa: ${outside.join(", ")}`, "OUTSIDE_CEILING");
  }
  if (!ctx.actorIsSuperAdmin) {
    const missing = list.filter((k) => !ctx.actorPermissions.has(k));
    if (missing.length > 0) {
      throw identidadeError.forbidden(`Você não pode conceder o que não possui: ${missing.join(", ")}`, "PRIVILEGE_ESCALATION");
    }
  }
}

/** Teto da empresa: só chaves do catálogo e nunca platformOnly (422). */
export function assertValidCeiling(keys: Iterable<string>, catalog: readonly CatalogEntry[]): string[] {
  const list = [...new Set(keys)];
  const byKey = new Map(catalog.map((c) => [c.key, c] as const));
  const bad = list.filter((k) => !byKey.has(k) || byKey.get(k)?.platformOnly);
  if (bad.length > 0) throw identidadeError.invalid("INVALID_CEILING", `Teto inválido (fora do catálogo ou restrito à plataforma): ${bad.join(", ")}`);
  return list.sort();
}
