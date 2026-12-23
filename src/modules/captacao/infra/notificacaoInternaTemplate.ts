/**
 * Variáveis dos avisos internos de estoque crítico (assunto do e-mail e texto do WhatsApp). Funções puras.
 * O corpo do e-mail é fixo e fica em estoqueEmailTemplate.ts. O assunto passa por `sanitizeHeader` (sem CR/LF/controles).
 */
import { fillNotificacaoTemplate, NOTIFICACAO_CONFIG_DEFAULTS, type NotificacaoVar } from "../domain/notificacaoInterna.ts";
import { severidade } from "../domain/estoque.ts";
import type { EstoqueCriticoEvent } from "../domain/estoqueAlerta.ts";
import { sanitizeHeader } from "./emailTemplates.ts";

const SITUACAO_LABEL: Record<string, string> = { EMERGENCIA: "Emergência", CRITICO: "Crítico", ALERTA: "Alerta", IDEAL: "Ideal", DESCONHECIDA: "Desconhecida" };

export type NotificacaoValues = Record<Exclude<NotificacaoVar, "nome">, string>;

/** Valor de {{nome}} quando o destinatário não tem nome cadastrado. */
export const NOME_PADRAO = "equipe";
/** Só o primeiro e o segundo nome ("Maria da Silva Souza" -> "Maria da"). */
export const doisPrimeirosNomes = (nome: string): string => nome.trim().split(/\s+/).slice(0, 2).join(" ");
const NOME_RE = /\{\{\s*nome\s*\}\}/;
/** O modelo já posiciona o nome com {{nome}}: então não se acrescenta a saudação automática. */
const usaNome = (...textos: string[]): boolean => textos.some((x) => NOME_RE.test(x));
/** Preenche as variáveis do evento e o {{nome}} (sem nome cadastrado, usa o padrão). */
const preencher = (template: string, values: NotificacaoValues, nome?: string | null): string => fillNotificacaoTemplate(template, { ...values, nome: (nome && doisPrimeirosNomes(nome)) || NOME_PADRAO });

/** Valores das variáveis de um evento (data/hora no fuso da configuração). */
export function valuesOf(event: EstoqueCriticoEvent, timeZone: string): NotificacaoValues {
  const num = (n: number | null) => (n === null ? "-" : String(n));
  return {
    tipoSanguineo: event.tipoSanguineo,
    situacao: SITUACAO_LABEL[event.situacao] ?? event.situacao,
    quantidade: String(event.quantidade),
    minimo: num(event.minimo),
    ideal: num(event.ideal),
    detectadoEm: new Intl.DateTimeFormat("pt-BR", { timeZone, dateStyle: "short", timeStyle: "short" }).format(event.detectadoEm),
  };
}

/** Abertura do WhatsApp: só quando o destinatário tem nome cadastrado. */
export const comSaudacao = (corpo: string, nome: string | null | undefined): string => (nome ? `Olá, ${doisPrimeirosNomes(nome)}!\n\n${corpo}` : corpo);

export { usaNome, preencher };
export const SEPARADOR = "\n\n----------------------------------------\n\n";

/** Mais grave primeiro; empate pelo tipo sanguíneo. */
export const ordenarEventos = (events: EstoqueCriticoEvent[]): EstoqueCriticoEvent[] =>
  [...events].sort((a, b) => severidade(a.situacao) - severidade(b.situacao) || a.tipoSanguineo.localeCompare(b.tipoSanguineo, "pt-BR"));

/** Assunto quando nenhum tipo está crítico (só acontece no e-mail de teste). */
const ASSUNTO_SEM_CRITICOS = "Estoque de sangue do HEMOSE";

/**
 * Assunto do e-mail: UM para todos os tipos do lote. {{tipoSanguineo}} lista os tipos ("O-, B-", do mais grave ao menos grave) e
 * {{situacao}} as situações distintas; as demais variáveis são do tipo mais grave.
 */
export function renderAssunto(template: string, events: EstoqueCriticoEvent[], timeZone: string, nome?: string | null): string {
  const ordenados = ordenarEventos(events);
  const [primeiro] = ordenados;
  if (!primeiro) return ASSUNTO_SEM_CRITICOS;
  const situacao = [...new Set(ordenados.map((e) => valuesOf(e, timeZone).situacao))].join(" / ");
  const values: NotificacaoValues = { ...valuesOf(primeiro, timeZone), tipoSanguineo: ordenados.map((e) => e.tipoSanguineo).join(", "), situacao };
  return sanitizeHeader(preencher(template, values, nome)) || sanitizeHeader(preencher(NOTIFICACAO_CONFIG_DEFAULTS.subject, values, nome));
}

/** Dados fictícios para a mensagem de teste do WhatsApp. */
export function sampleEvent(now: Date): EstoqueCriticoEvent {
  return { tipoSanguineo: "O-", situacao: "CRITICO", situacaoAnterior: null, quantidade: 3, minimo: 10, ideal: 30, detectadoEm: now, evento: "estoque.critico" };
}
