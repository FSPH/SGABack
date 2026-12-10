/**
 * Regras do módulo comercial (puras). O "Núcleo" (módulos de código `identidade` e `cobranca` do registro de permissões) é SEMPRE livre:
 * suas chaves e o code reservado nunca entram num módulo cobrável. Chaves platformOnly também não (são do super-admin, não da empresa).
 */
export const MODULOS_NUCLEO: readonly string[] = ["identidade", "cobranca"];

/** Códigos que o catálogo não aceita (espelha o CHECK billing_modules_code_check). */
export const CODES_RESERVADOS: readonly string[] = [...MODULOS_NUCLEO, "nucleo"];

export const MODULO_CODE_PATTERN = /^[a-z][a-z0-9_]{1,39}$/;

/** Item do registro de permissões, no formato que a cobrança precisa (porta; a infra lê o permissionRegistry). */
export interface PermissaoRegistrada {
  readonly key: string;
  readonly module: string;
  readonly platformOnly?: boolean;
}

/** Problemas das chaves de permissão de um módulo cobrável (vazio = ok): inexistente no registro, do Núcleo, platformOnly ou repetida. */
export function problemasDasChaves(chaves: readonly string[], registro: readonly PermissaoRegistrada[]): string[] {
  const porChave = new Map(registro.map((p) => [p.key, p]));
  const problemas: string[] = [];
  const vistas = new Set<string>();
  for (const chave of chaves) {
    if (vistas.has(chave)) {
      problemas.push(`${chave}: repetida`);
      continue;
    }
    vistas.add(chave);
    const p = porChave.get(chave);
    if (!p) problemas.push(`${chave}: não existe no catálogo de permissões`);
    else if (p.platformOnly) problemas.push(`${chave}: permissão só de plataforma`);
    else if (MODULOS_NUCLEO.includes(p.module)) problemas.push(`${chave}: pertence ao Núcleo (sempre livre)`);
  }
  return problemas;
}
