/**
 * Porta de entitlements: quais permissões a empresa contratou. O módulo Cobrança registra a implementação (só com COBRANCA_ENABLED=true);
 * o padrão é `all: true` (nada é cortado). A identidade usa o resultado para INTERSECTAR as permissões efetivas e inclui `version` na chave
 * do cache de permissões (mudou o contrato => as permissões em cache deixam de valer). Sem erro: falha => `all: true` (fail-open, com log).
 */

export interface Entitlements {
  /** true = sem corte (empresa isenta, em TRIAL ou sem assinatura vigente): `keys` é ignorado. */
  readonly all: boolean;
  /** Muda sempre que o contrato/estado muda (billing_contas.entitlements_version). */
  readonly version: number;
  /** Chaves de permissão liberadas (módulos contratados + chaves do Núcleo, que nunca são cortadas). */
  readonly keys: ReadonlySet<string>;
}

export interface EntitlementPort {
  forEmpresa(empresaId: number): Promise<Entitlements>;
}

export const ALL_ENTITLEMENTS: Entitlements = { all: true, version: 0, keys: new Set() };

const defaultPort: EntitlementPort = { forEmpresa: async () => ALL_ENTITLEMENTS };

let port: EntitlementPort = defaultPort;

export function registerEntitlementPort(next: EntitlementPort): void {
  port = next;
}

export function getEntitlementPort(): EntitlementPort {
  return port;
}

/** Volta ao padrão (testes). */
export function resetEntitlementPort(): void {
  port = defaultPort;
}

/** Entitlements da empresa; nunca lança (erro => all: true, fail-open com log). */
export async function getEntitlements(empresaId: number): Promise<Entitlements> {
  try {
    return await port.forEmpresa(empresaId);
  } catch (e) {
    console.error(`[billing] entitlements falhou (sem corte, fail-open) empresa=${empresaId}: ${e instanceof Error ? e.message : String(e)}`);
    return ALL_ENTITLEMENTS;
  }
}

/** Interseção pura: permissões efetivas ∩ entitlements. */
export function applyEntitlements(permissions: ReadonlySet<string>, entitlements: Entitlements): ReadonlySet<string> {
  if (entitlements.all) return permissions;
  return new Set([...permissions].filter((k) => entitlements.keys.has(k)));
}
