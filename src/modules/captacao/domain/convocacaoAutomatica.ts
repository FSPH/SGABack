/**
 * Convocação automática de doadores por WhatsApp: configuração por empresa (regras PURAS, sem I/O).
 * Liga/desliga, DDD prioritário, a agenda do link (resposta SIM) e os parâmetros da fila (tipo chamado, prioridade por frequência/recência,
 * teto por convocação e cooldown) vêm da tela (banco); a Evolution continua no env do servidor.
 */
import { z } from "zod";

/** Quem a convocação AUTOMÁTICA chama: só o MESMO tipo do estoque em falta, ou todos os tipos compatíveis (o mesmo tipo vai na frente). */
export const TIPOS_ALVO = ["EXATO", "COMPATIVEIS"] as const;
export type TipoAlvo = (typeof TIPOS_ALVO)[number];

/** Teto de destinatários de UMA convocação automática (o teto absoluto do sistema é MAX_CONVOCACAO_DESTINATARIOS). */
export const MAX_CONVOCACAO_DESTINATARIOS = 500;
export const COOLDOWN_DIAS_MAX = 365;

/**
 * Padrão quando a empresa nunca configurou (sem linha): desligada, DDD 79 na frente da fila, sem agenda, só o tipo exato, fila por
 * frequência (doações em 12 meses) e por doação mais recente, teto de 500 e cooldown do servidor (null).
 */
export const CONVOCACAO_AUTO_DEFAULTS = {
  enabled: false,
  dddPrioritario: "79",
  agendaId: null,
  tipoAlvo: "EXATO",
  priorizarFrequencia: true,
  priorizarRecencia: true,
  maxDestinatarios: MAX_CONVOCACAO_DESTINATARIOS,
  cooldownDias: null,
} as const;

/** "" = sem prioridade; senão 2 dígitos de 11 a 99 (DDD não tem zero). */
const dddPrioritario = z.string().regex(/^([1-9][1-9])?$/, "Informe um DDD de 2 dígitos (11 a 99) ou deixe vazio");

export const AGENDA_OBRIGATORIA = "Escolha a agenda do link de agendamento para ligar a convocação automática";

/**
 * `agendaId` ausente = mantém a agenda salva; `null` = remove a agenda (só com `enabled=false`). A regra sobre o valor EFETIVO
 * (entrada nova ou o já salvo) fica em `agendaEfetivaErro`, que precisa do estado atual.
 */
export const ConvocacaoAutoInputSchema = z
  .object({
    enabled: z.boolean(),
    dddPrioritario,
    agendaId: z.number().int().positive().max(2_147_483_647).nullable().optional(),
    // Parâmetros da fila: ausente = mantém o valor salvo (clientes antigos não os conhecem).
    tipoAlvo: z.enum(TIPOS_ALVO).optional(),
    priorizarFrequencia: z.boolean().optional(),
    priorizarRecencia: z.boolean().optional(),
    maxDestinatarios: z.number().int().min(1).max(MAX_CONVOCACAO_DESTINATARIOS).optional(),
    /** null = usa o cooldown do servidor. */
    cooldownDias: z.number().int().min(0).max(COOLDOWN_DIAS_MAX).nullable().optional(),
  })
  .strict()
  .superRefine((b, ctx) => {
    if (b.enabled && b.agendaId === null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["agendaId"], message: AGENDA_OBRIGATORIA });
  });
export type ConvocacaoAutoInput = z.infer<typeof ConvocacaoAutoInputSchema>;

/** Estado salvo (agenda sempre explícita: null = sem agenda). */
export type ConvocacaoAutoSalva = {
  enabled: boolean;
  dddPrioritario: string;
  agendaId: number | null;
  tipoAlvo: TipoAlvo;
  priorizarFrequencia: boolean;
  priorizarRecencia: boolean;
  maxDestinatarios: number;
  cooldownDias: number | null;
};
export type ConvocacaoAutoConfig = ConvocacaoAutoSalva & { updatedAt: string | null };

/** Configuração resultante: o que veio na entrada, com a agenda salva quando `agendaId` está ausente. */
export function configEfetiva(atual: ConvocacaoAutoSalva, input: ConvocacaoAutoInput): ConvocacaoAutoSalva {
  return {
    enabled: input.enabled,
    dddPrioritario: input.dddPrioritario,
    agendaId: input.agendaId === undefined ? atual.agendaId : input.agendaId,
    tipoAlvo: input.tipoAlvo ?? atual.tipoAlvo,
    priorizarFrequencia: input.priorizarFrequencia ?? atual.priorizarFrequencia,
    priorizarRecencia: input.priorizarRecencia ?? atual.priorizarRecencia,
    maxDestinatarios: input.maxDestinatarios ?? atual.maxDestinatarios,
    cooldownDias: input.cooldownDias === undefined ? atual.cooldownDias : input.cooldownDias,
  };
}

/** Ligada sem agenda (efetiva) => mensagem do campo agendaId; senão null. */
export function agendaEfetivaErro(efetiva: ConvocacaoAutoSalva): string | null {
  return efetiva.enabled && efetiva.agendaId == null ? AGENDA_OBRIGATORIA : null;
}

/** Nomes dos campos que mudaram (auditoria: nunca os valores). */
export function changedConvocacaoAutoFields(current: ConvocacaoAutoSalva, next: ConvocacaoAutoSalva): string[] {
  return (Object.keys(CONVOCACAO_AUTO_DEFAULTS) as Array<keyof ConvocacaoAutoSalva>).filter((k) => current[k] !== next[k]);
}
