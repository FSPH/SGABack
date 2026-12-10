/** Motivos catalogados para chamar uma senha fora da ordem da fila. Só o rótulo vai para ticket_events.reason (nunca texto livre). */
export const OUT_OF_ORDER_REASONS = {
  retorno_exame: "Retorno de exame ou documento",
  necessidade_urgente: "Necessidade urgente",
  senha_errada: "Senha emitida errada",
  coordenacao: "Orientação da coordenação",
} as const;

export type OutOfOrderCode = keyof typeof OUT_OF_ORDER_REASONS;

export const OUT_OF_ORDER_PREFIX = "Fora da ordem: ";

/** Rótulo do evento para o código informado, ou null se o código não for catalogado. */
export function outOfOrderLabel(code: unknown): string | null {
  if (typeof code !== "string" || !Object.prototype.hasOwnProperty.call(OUT_OF_ORDER_REASONS, code)) return null;
  return `${OUT_OF_ORDER_PREFIX}${OUT_OF_ORDER_REASONS[code as OutOfOrderCode]}`;
}
