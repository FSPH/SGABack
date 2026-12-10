/**
 * Porta do gate de cobrança (Clean Architecture): a platform (authMiddleware, resolvers públicos, jobs, WebSocket) pergunta "esta empresa pode
 * usar esta SUPERFÍCIE agora?" sem conhecer o módulo Cobrança. O módulo registra a implementação no boot (só com COBRANCA_ENABLED=true);
 * sem registro o padrão é PERMISSIVO (nada bloqueia). `checkAccess` nunca lança nem nega por erro: fail-open com log.
 */

/** Superfícies de uso do produto (ver surfaceOf.ts e a tabela em modules/cobranca/domain/politicaDeAcesso.ts). */
export const BILLING_SURFACES = ["auth_assinatura", "admin_leitura", "admin_escrita", "operacao", "publico", "jobs"] as const;
export type BillingSurface = (typeof BILLING_SURFACES)[number];

export type BillingBlockCode = "BILLING_RESTRICTED" | "BILLING_SUSPENDED";

export type AccessDecision =
  | {
      readonly allowed: true;
      /** Estado de acesso da empresa (texto do módulo Cobrança); null = gate desligado/desconhecido. */
      readonly state: string | null;
    }
  | { readonly allowed: false; readonly state: string; readonly code: BillingBlockCode; readonly message: string };

export type AccessBlocked = Extract<AccessDecision, { allowed: false }>;

/** Guarda de tipo (o tsconfig não é strict: `!d.allowed` sozinho não estreita a união). */
export const isBlocked = (d: AccessDecision): d is AccessBlocked => !d.allowed;

export interface AccessGate {
  check(empresaId: number, surface: BillingSurface): Promise<AccessDecision>;
}

export const ALLOW_ALL: AccessDecision = { allowed: true, state: null };

const permissiveGate: AccessGate = { check: async () => ALLOW_ALL };

let gate: AccessGate = permissiveGate;

export function registerAccessGate(next: AccessGate): void {
  gate = next;
}

export function getAccessGate(): AccessGate {
  return gate;
}

/** Volta ao gate permissivo (testes). */
export function resetAccessGate(): void {
  gate = permissiveGate;
}

/** Consulta o gate. NUNCA lança: erro do gate vira "permitido" (fail-open) com log. */
export async function checkAccess(empresaId: number, surface: BillingSurface): Promise<AccessDecision> {
  try {
    return await gate.check(empresaId, surface);
  } catch (e) {
    console.error(`[billing] gate falhou (liberado, fail-open) empresa=${empresaId} superfície=${surface}: ${e instanceof Error ? e.message : String(e)}`);
    return ALLOW_ALL;
  }
}

/** Status HTTP do bloqueio por cobrança. */
export const BILLING_BLOCK_STATUS = 402;
export const BILLING_STATE_HEADER = "X-Billing-State";

/** Corpo do 402: { code, state, message } (mais `error`, o campo que os clientes já leem nas demais respostas de erro). */
export function blockedBody(decision: AccessBlocked) {
  return { error: decision.message, message: decision.message, code: decision.code, state: decision.state };
}

/** O header X-Billing-State aparece em todo estado diferente de ATIVA (e some com o gate desligado). */
export function billingStateHeader(decision: AccessDecision): string | null {
  return decision.state !== null && decision.state !== "ATIVA" ? decision.state : null;
}
