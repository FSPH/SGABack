/**
 * Estado de acesso de uma conta de cobrança (espelha o CHECK de billing_contas.access_state). Em ordem crescente de restrição a partir de
 * ATIVA: AVISO (só avisa) < RESTRITA < SUSPENSA < CORTADA. ISENTA (empresa isenta) e TRIAL (período de teste) são estados sem cobrança em aberto.
 */
export const ESTADOS_ACESSO = ["ISENTA", "TRIAL", "ATIVA", "AVISO", "RESTRITA", "SUSPENSA", "CORTADA"] as const;

export type EstadoAcesso = (typeof ESTADOS_ACESSO)[number];

export const isEstadoAcesso = (valor: unknown): valor is EstadoAcesso => typeof valor === "string" && (ESTADOS_ACESSO as readonly string[]).includes(valor);
