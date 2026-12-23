/**
 * Alerta de estoque sanguíneo crítico: regras puras (sem I/O). Quem lê a view, guarda o estado e envia
 * fica nas portas de application/estoqueAlertaPorts.ts.
 */
import type { EstoqueSanguineoDto, SituacaoEstoque } from "./estoque.ts";
import { parseSituacao, severidade } from "./estoque.ts";

export interface EstoqueCriticoEvent {
  tipoSanguineo: string;
  situacao: SituacaoEstoque;
  situacaoAnterior: SituacaoEstoque | null;
  quantidade: number;
  minimo: number | null;
  ideal: number | null;
  detectadoEm: Date;
  evento: "estoque.emergencia" | "estoque.critico" | "estoque.normalizado";
}

export type DecisaoNotificacao = "NOTIFICAR" | "IGNORAR" | "RESOLVIDO";

/** Níveis aceitos como gatilho (ESTOQUE_ALERTA_NIVEL). */
export const NIVEIS_ALERTA = ["CRITICO", "EMERGENCIA"] as const satisfies readonly SituacaoEstoque[];
export type NivelAlerta = (typeof NIVEIS_ALERTA)[number];

const atinge = (situacao: SituacaoEstoque, nivelMinimo: SituacaoEstoque) => severidade(situacao) <= severidade(nivelMinimo);

/** Itens cuja situação é tão grave quanto `nivelMinimo` ou pior (ex.: "CRITICO" pega CRITICO e EMERGENCIA). */
export function detectarCriticos(itens: EstoqueSanguineoDto[], nivelMinimo: SituacaoEstoque): EstoqueSanguineoDto[] {
  return itens.filter((i) => atinge(parseSituacao(i.situacao), nivelMinimo));
}

/**
 * Tabela de transições por tipo sanguíneo:
 * - situação DESCONHECIDA => IGNORAR (nunca resolve nem notifica);
 * - não crítico e sem estado => IGNORAR; não crítico com estado => RESOLVIDO (normalizou);
 * - crítico sem estado => NOTIFICAR; piorou (ex.: CRITICO -> EMERGENCIA) => NOTIFICAR;
 * - continua crítico: NOTIFICAR de novo só após `repetirMs` (<= 0 desliga o lembrete); senão IGNORAR.
 */
export function decidirNotificacao(
  situacaoAtual: SituacaoEstoque,
  estadoAnterior: { situacao: string; notificadoEm: Date } | undefined,
  agora: Date,
  repetirMs: number,
  nivelMinimo: SituacaoEstoque,
): DecisaoNotificacao {
  // Leitura sem classificação (view sem situação/texto desconhecido) não prova que o estoque normalizou: mantém o estado como está.
  if (situacaoAtual === "DESCONHECIDA") return "IGNORAR";
  if (!atinge(situacaoAtual, nivelMinimo)) return estadoAnterior ? "RESOLVIDO" : "IGNORAR";
  if (!estadoAnterior) return "NOTIFICAR";
  if (severidade(situacaoAtual) < severidade(parseSituacao(estadoAnterior.situacao))) return "NOTIFICAR";
  if (repetirMs > 0 && agora.getTime() - estadoAnterior.notificadoEm.getTime() >= repetirMs) return "NOTIFICAR";
  return "IGNORAR";
}

/** Nome do evento de um item que entrou/continua crítico. */
export const eventoDe = (situacao: SituacaoEstoque): EstoqueCriticoEvent["evento"] =>
  situacao === "EMERGENCIA" ? "estoque.emergencia" : "estoque.critico";

/** Eventos dos tipos que estão no nível de alerta numa leitura avulsa (sem estado anterior): ao ligar o aviso e no e-mail de teste. */
export function eventosCriticos(itens: EstoqueSanguineoDto[], nivelMinimo: SituacaoEstoque, detectadoEm: Date): EstoqueCriticoEvent[] {
  return detectarCriticos(itens, nivelMinimo).map((i) => {
    const situacao = parseSituacao(i.situacao);
    return { tipoSanguineo: i.tipoSanguineo, situacao, situacaoAnterior: null, quantidade: i.quantidade, minimo: i.minimo, ideal: i.ideal, detectadoEm, evento: eventoDe(situacao) };
  });
}
