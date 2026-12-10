/**
 * Permissões efetivas (puro): (papéis ∪ grants) − denies, ∩ teto da empresa.
 *  - escrever/gerir implica ler (só quando a chave `.ler` existe no catálogo); `captacao.*.gerir` implica `captacao.atendimento`;
 *  - negar uma chave derruba toda chave que a implica (negar `.ler` derruba `.escrever`/`.gerir`);
 *  - o teto é expandido pelas mesmas implicações (teto com `.escrever` cobre o `.ler` dele) e sempre inclui as chaves `ceilingExempt`
 *    (ex.: assinatura.*: toda empresa as alcança, mesmo com um teto definido antes de elas existirem);
 *  - chaves platformOnly nunca entram para usuário de empresa.
 * O administrador da empresa parte de TODO o catálogo (não platformOnly) e fica limitado pelo teto e pelos denies.
 */
export interface CatalogEntry {
  readonly key: string;
  readonly platformOnly?: boolean;
  readonly ceilingExempt?: boolean;
}

const ATENDIMENTO_KEY = "captacao.atendimento";

/** Chaves que `key` implica (além de si), restritas ao catálogo. */
export function impliedKeys(key: string, catalog: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const last = key.lastIndexOf(".");
  const suffix = key.slice(last + 1);
  if (suffix === "escrever" || suffix === "gerir") {
    const ler = `${key.slice(0, last)}.ler`;
    if (catalog.has(ler)) out.push(ler);
  }
  if (key.startsWith("captacao.") && suffix === "gerir" && catalog.has(ATENDIMENTO_KEY)) out.push(ATENDIMENTO_KEY);
  return out;
}

/** Teto efetivo da empresa: o teto expandido pelas implicações + as chaves do catálogo isentas de teto (nunca platformOnly). */
export function effectiveCeiling(teto: Iterable<string>, catalog: readonly CatalogEntry[]): Set<string> {
  const keys = new Set(catalog.map((c) => c.key));
  const ceiling = expandImplications(teto, keys);
  for (const c of catalog) if (c.ceilingExempt && !c.platformOnly) ceiling.add(c.key);
  return ceiling;
}

/** Fecho: as chaves + tudo o que elas implicam. */
export function expandImplications(keys: Iterable<string>, catalog: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const k of keys) {
    out.add(k);
    for (const i of impliedKeys(k, catalog)) out.add(i);
  }
  return out;
}

export interface EffectiveInput {
  readonly catalog: readonly CatalogEntry[];
  readonly rolePermissions: Iterable<string>;
  readonly grants: Iterable<string>;
  readonly denies: Iterable<string>;
  readonly teto: Iterable<string>;
  readonly isEmpresaAdmin: boolean;
}

export function effectivePermissions(input: EffectiveInput): Set<string> {
  const catalog = new Set(input.catalog.map((c) => c.key));
  const platformOnly = new Set(input.catalog.filter((c) => c.platformOnly).map((c) => c.key));
  const inCatalog = (k: string) => catalog.has(k) && !platformOnly.has(k);

  const base = input.isEmpresaAdmin
    ? [...catalog].filter(inCatalog)
    : [...input.rolePermissions, ...input.grants].filter(inCatalog);
  const granted = expandImplications(base, catalog);

  const denied = new Set<string>();
  for (const d of input.denies) {
    denied.add(d);
    // quem implica a chave negada cai junto (negar .ler derruba .escrever/.gerir)
    for (const k of granted) if (impliedKeys(k, catalog).includes(d)) denied.add(k);
  }

  const teto = effectiveCeiling(input.teto, input.catalog);
  return new Set([...granted].filter((k) => !denied.has(k) && teto.has(k) && inCatalog(k)));
}
