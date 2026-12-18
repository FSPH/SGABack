/**
 * Render do aviso interno de estoque crítico (texto + HTML). Funções puras.
 * O corpo é TEXTO PURO: depois de preencher as variáveis, tudo passa por `textToHtml` (escapa e converte quebras de linha),
 * então nem o template do admin nem os valores viram HTML. O assunto passa por `sanitizeHeader` (sem CR/LF/controles).
 */
import { fillNotificacaoTemplate, NOTIFICACAO_CONFIG_DEFAULTS, type NotificacaoVar } from "../domain/notificacaoInterna.ts";
import { severidade } from "../domain/estoque.ts";
import type { EstoqueCriticoEvent } from "../domain/estoqueAlerta.ts";
import { escapeHtml, sanitizeHeader, textToHtml, type EmailContent } from "./emailTemplates.ts";

const SITUACAO_LABEL: Record<string, string> = { EMERGENCIA: "Emergência", CRITICO: "Crítico", ALERTA: "Alerta", IDEAL: "Ideal", DESCONHECIDA: "Desconhecida" };

const FOOTER = "Aviso interno automático do SGA. Para deixar de receber, peça ao administrador para marcar seu e-mail como descadastrado.";

export type NotificacaoTemplate = { subject: string; body: string };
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

/** Monta o e-mail final (texto + HTML com rodapé) a partir do corpo já preenchido e do assunto já preenchido. */
function compose(subjectFilled: string, text: string): EmailContent {
  const subject = sanitizeHeader(subjectFilled) || sanitizeHeader(NOTIFICACAO_CONFIG_DEFAULTS.subject);
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#222">${textToHtml(text)}<hr style="border:none;border-top:1px solid #ddd;margin:20px 0"><p style="font-size:12px;color:#777">${escapeHtml(FOOTER)}</p></div>`;
  return { subject, text: `${text}\n\n--\n${FOOTER}`, html };
}

/** Abertura personalizada: só quando o destinatário tem nome cadastrado (sem nome, o e-mail segue como antes). */
export const comSaudacao = (corpo: string, nome: string | null | undefined): string => (nome ? `Olá, ${doisPrimeirosNomes(nome)}!\n\n${corpo}` : corpo);

export function renderNotificacao(template: NotificacaoTemplate, values: NotificacaoValues, nome?: string | null): EmailContent {
  const saudar = usaNome(template.subject, template.body) ? null : nome;
  return compose(preencher(template.subject, values, nome), comSaudacao(preencher(template.body, values, nome), saudar));
}

export { usaNome, preencher };
export const SEPARADOR = "\n\n----------------------------------------\n\n";

/** Mais grave primeiro; empate pelo tipo sanguíneo. */
export const ordenarEventos = (events: EstoqueCriticoEvent[]): EstoqueCriticoEvent[] =>
  [...events].sort((a, b) => severidade(a.situacao) - severidade(b.situacao) || a.tipoSanguineo.localeCompare(b.tipoSanguineo, "pt-BR"));

/**
 * UM e-mail para vários tipos sanguíneos: o corpo do modelo é repetido uma vez por tipo (mais grave primeiro), separado por uma linha;
 * no assunto, {{tipoSanguineo}} lista todos os tipos ("O-, B-") e {{situacao}} as situações distintas, da pior para a melhor.
 * Com um único evento é idêntico a renderNotificacao. Com `nome`, o e-mail abre UMA vez com "Olá, <nome>!" (antes dos blocos).
 */
export function renderEventos(template: NotificacaoTemplate, events: EstoqueCriticoEvent[], timeZone: string, nome?: string | null): EmailContent {
  const ordenados = ordenarEventos(events);
  if (ordenados.length === 0) throw new Error("renderEventos sem eventos");
  const [primeiro] = ordenados;
  if (ordenados.length === 1) return renderNotificacao(template, valuesOf(primeiro!, timeZone), nome);
  const situacoes = [...new Set(ordenados.map((e) => valuesOf(e, timeZone).situacao))].join(" / ");
  const assunto: NotificacaoValues = { ...valuesOf(primeiro!, timeZone), tipoSanguineo: ordenados.map((e) => e.tipoSanguineo).join(", "), situacao: situacoes };
  const corpo = ordenados.map((e) => preencher(template.body, valuesOf(e, timeZone), nome)).join(SEPARADOR);
  return compose(preencher(template.subject, assunto, nome), comSaudacao(corpo, usaNome(template.subject, template.body) ? null : nome));
}

/** Dados fictícios para o e-mail de teste. */
export function sampleEvent(now: Date): EstoqueCriticoEvent {
  return { tipoSanguineo: "O-", situacao: "CRITICO", situacaoAnterior: null, quantidade: 3, minimo: 10, ideal: 30, detectadoEm: now, evento: "estoque.critico" };
}
