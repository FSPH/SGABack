/**
 * Render do aviso interno de estoque crítico (texto + HTML). Funções puras.
 * O corpo é TEXTO PURO: depois de preencher as variáveis, tudo passa por `textToHtml` (escapa e converte quebras de linha),
 * então nem o template do admin nem os valores viram HTML. O assunto passa por `sanitizeHeader` (sem CR/LF/controles).
 */
import { fillNotificacaoTemplate, NOTIFICACAO_CONFIG_DEFAULTS, type NotificacaoVar } from "../domain/notificacaoInterna.ts";
import type { EstoqueCriticoEvent } from "../domain/estoqueAlerta.ts";
import { escapeHtml, sanitizeHeader, textToHtml, type EmailContent } from "./emailTemplates.ts";

const SITUACAO_LABEL: Record<string, string> = { EMERGENCIA: "Emergência", CRITICO: "Crítico", ALERTA: "Alerta", IDEAL: "Ideal", DESCONHECIDA: "Desconhecida" };

const FOOTER = "Aviso interno automático do SGA. Para deixar de receber, peça ao administrador para marcar seu e-mail como descadastrado.";

export type NotificacaoTemplate = { subject: string; body: string };
export type NotificacaoValues = Record<NotificacaoVar, string>;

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

export function renderNotificacao(template: NotificacaoTemplate, values: NotificacaoValues): EmailContent {
  const text = fillNotificacaoTemplate(template.body, values);
  const subject = sanitizeHeader(fillNotificacaoTemplate(template.subject, values)) || sanitizeHeader(NOTIFICACAO_CONFIG_DEFAULTS.subject);
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#222">${textToHtml(text)}<hr style="border:none;border-top:1px solid #ddd;margin:20px 0"><p style="font-size:12px;color:#777">${escapeHtml(FOOTER)}</p></div>`;
  return { subject, text: `${text}\n\n--\n${FOOTER}`, html };
}

/** Dados fictícios para o e-mail de teste. */
export function sampleEvent(now: Date): EstoqueCriticoEvent {
  return { tipoSanguineo: "O-", situacao: "CRITICO", situacaoAnterior: null, quantidade: 3, minimo: 10, ideal: 30, detectadoEm: now, evento: "estoque.critico" };
}
