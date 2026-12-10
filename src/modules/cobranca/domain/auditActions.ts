/** Ações gravadas em billing_audit_log (texto livre no banco: ação nova não exige migration). */
export const COBRANCA_AUDIT_ACTION = {
  MODULO_CRIADO: "modulo.criado",
  MODULO_ATUALIZADO: "modulo.atualizado",
  PRECO_CRIADO: "preco.criado",
  REGUA_ATUALIZADA: "regua.atualizada",
  REGUA_OVERRIDE_DEFINIDA: "regua.override_definida",
  REGUA_OVERRIDE_REMOVIDA: "regua.override_removida",
  ISENCAO_DEFINIDA: "conta.isencao_definida",
  TRIAL_DEFINIDO: "conta.trial_definido",
  CONTA_REAVALIADA: "conta.reavaliada",
  MODULO_SINCRONIZADO: "modulo.sincronizado",
  CONTA_RECONCILIADA: "conta.reconciliada",
  ASSINATURA_CHECKOUT_INICIADO: "assinatura.checkout_iniciado",
  ASSINATURA_MODULOS_ALTERADOS: "assinatura.modulos_alterados",
} as const;

export type CobrancaAuditAction = (typeof COBRANCA_AUDIT_ACTION)[keyof typeof COBRANCA_AUDIT_ACTION];
