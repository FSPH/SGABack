/**
 * Convocação automática de doadores por WhatsApp: configuração por empresa (regras PURAS, sem I/O).
 * Liga/desliga e DDD prioritário vêm da tela (banco); a Evolution continua no env do servidor.
 */
import { z } from "zod";

/** Padrão quando a empresa nunca configurou (sem linha): desligada, DDD 79 na frente da fila. */
export const CONVOCACAO_AUTO_DEFAULTS = { enabled: false, dddPrioritario: "79" } as const;

/** "" = sem prioridade; senão 2 dígitos de 11 a 99 (DDD não tem zero). */
const dddPrioritario = z.string().regex(/^([1-9][1-9])?$/, "Informe um DDD de 2 dígitos (11 a 99) ou deixe vazio");

export const ConvocacaoAutoInputSchema = z.object({ enabled: z.boolean(), dddPrioritario }).strict();
export type ConvocacaoAutoInput = z.infer<typeof ConvocacaoAutoInputSchema>;

export type ConvocacaoAutoConfig = ConvocacaoAutoInput & { updatedAt: string | null };

/** Nomes dos campos que mudaram (auditoria: nunca os valores). */
export function changedConvocacaoAutoFields(current: ConvocacaoAutoInput, next: ConvocacaoAutoInput): string[] {
  return (Object.keys(CONVOCACAO_AUTO_DEFAULTS) as Array<keyof ConvocacaoAutoInput>).filter((k) => current[k] !== next[k]);
}
