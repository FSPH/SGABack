/** Ações gravadas em billing_audit_log (texto livre no banco: ação nova não exige migration). */
export const COBRANCA_AUDIT_ACTION = {
  MODULO_CRIADO: "modulo.criado",
  MODULO_ATUALIZADO: "modulo.atualizado",
  PRECO_CRIADO: "preco.criado",
  REGUA_ATUALIZADA: "regua.atualizada",
} as const;

export type CobrancaAuditAction = (typeof COBRANCA_AUDIT_ACTION)[keyof typeof COBRANCA_AUDIT_ACTION];
