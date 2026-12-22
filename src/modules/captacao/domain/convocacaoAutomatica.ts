/**
 * Convocação automática de doadores por WhatsApp: configuração por empresa (regras PURAS, sem I/O).
 * Liga/desliga, DDD prioritário e a agenda do link (resposta SIM) vêm da tela (banco); a Evolution continua no env do servidor.
 */
import { z } from "zod";

/** Padrão quando a empresa nunca configurou (sem linha): desligada, DDD 79 na frente da fila, sem agenda. */
export const CONVOCACAO_AUTO_DEFAULTS = { enabled: false, dddPrioritario: "79", agendaId: null } as const;

/** "" = sem prioridade; senão 2 dígitos de 11 a 99 (DDD não tem zero). */
const dddPrioritario = z.string().regex(/^([1-9][1-9])?$/, "Informe um DDD de 2 dígitos (11 a 99) ou deixe vazio");

export const AGENDA_OBRIGATORIA = "Escolha a agenda do link de agendamento para ligar a convocação automática";

/**
 * `agendaId` ausente = mantém a agenda salva; `null` = remove a agenda (só com `enabled=false`). A regra sobre o valor EFETIVO
 * (entrada nova ou o já salvo) fica em `agendaEfetivaErro`, que precisa do estado atual.
 */
export const ConvocacaoAutoInputSchema = z
  .object({ enabled: z.boolean(), dddPrioritario, agendaId: z.number().int().positive().max(2_147_483_647).nullable().optional() })
  .strict()
  .superRefine((b, ctx) => {
    if (b.enabled && b.agendaId === null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["agendaId"], message: AGENDA_OBRIGATORIA });
  });
export type ConvocacaoAutoInput = z.infer<typeof ConvocacaoAutoInputSchema>;

/** Estado salvo (agenda sempre explícita: null = sem agenda). */
export type ConvocacaoAutoSalva = { enabled: boolean; dddPrioritario: string; agendaId: number | null };
export type ConvocacaoAutoConfig = ConvocacaoAutoSalva & { updatedAt: string | null };

/** Configuração resultante: o que veio na entrada, com a agenda salva quando `agendaId` está ausente. */
export function configEfetiva(atual: ConvocacaoAutoSalva, input: ConvocacaoAutoInput): ConvocacaoAutoSalva {
  return { enabled: input.enabled, dddPrioritario: input.dddPrioritario, agendaId: input.agendaId === undefined ? atual.agendaId : input.agendaId };
}

/** Ligada sem agenda (efetiva) => mensagem do campo agendaId; senão null. */
export function agendaEfetivaErro(efetiva: ConvocacaoAutoSalva): string | null {
  return efetiva.enabled && efetiva.agendaId == null ? AGENDA_OBRIGATORIA : null;
}

/** Nomes dos campos que mudaram (auditoria: nunca os valores). */
export function changedConvocacaoAutoFields(current: ConvocacaoAutoSalva, next: ConvocacaoAutoSalva): string[] {
  return (Object.keys(CONVOCACAO_AUTO_DEFAULTS) as Array<keyof ConvocacaoAutoSalva>).filter((k) => current[k] !== next[k]);
}
