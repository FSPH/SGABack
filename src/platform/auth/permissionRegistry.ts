/**
 * Catálogo de permissões: cada módulo declara as suas chaves (`modulo.recurso.acao`) em `domain/permissions.ts` e as registra
 * no próprio index.ts. A platform só enxerga o registro (não importa módulos). Escrever/gerir implica ler (regra do catálogo).
 */

export interface PermissionDef {
  readonly key: string;
  readonly descricao: string;
  /** Só super-admin pode ter (ex.: plataforma.empresas.gerir). */
  readonly platformOnly?: boolean;
  /**
   * Fora do teto de permissões da empresa: alcançável mesmo que o teto (definido antes da chave existir) não a contenha. Para chaves
   * que toda empresa precisa (ex.: assinatura.*, para poder pagar) e que o super-admin não deveria ter de reabrir uma a uma.
   */
  readonly ceilingExempt?: boolean;
}

export interface RegisteredPermission extends PermissionDef {
  readonly module: string;
}

/** Convenção das chaves: 2 a 4 segmentos minúsculos separados por ponto (ex.: `cadastros.salas.liberar`, `app.acessar`). */
export const PERMISSION_KEY_PATTERN = /^[a-z]+(\.[a-z]+){1,3}$/;

const registry = new Map<string, RegisteredPermission>();

/**
 * Registra as chaves de um módulo. Idempotente para o mesmo módulo (recarga/testes); chave repetida em OUTRO módulo ou fora da
 * convenção lança (erro de programação detectado no boot).
 */
export function registerPermissions(module: string, defs: readonly PermissionDef[]): void {
  for (const def of defs) {
    if (!PERMISSION_KEY_PATTERN.test(def.key)) throw new Error(`Chave de permissão inválida: "${def.key}"`);
    const existing = registry.get(def.key);
    if (existing && existing.module !== module) {
      throw new Error(`Permissão "${def.key}" já registrada pelo módulo "${existing.module}"`);
    }
  }
  for (const def of defs) registry.set(def.key, { ...def, module });
}

export function listPermissions(): readonly RegisteredPermission[] {
  return [...registry.values()];
}

/** Uso em testes. */
export function clearPermissionRegistry(): void {
  registry.clear();
}
