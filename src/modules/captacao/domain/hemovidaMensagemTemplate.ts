/**
 * Textos de WhatsApp personalizáveis por empresa (convocação por estoque crítico e resposta SIM com o link de agendamento).
 * Reusa o tokenizer genérico de captacaoEmailTemplate.ts (não é exclusivo de e-mail: só `{variavel}` em minúsculas, de um
 * conjunto fechado por mensagem). null = texto padrão (TEMPLATE_CONVOCACAO / textoResposta).
 */
import { HIDDEN_CHARS_RE, unknownVars } from "./captacaoEmailTemplate.ts";

export const MENSAGEM_TEMPLATE_VARS = {
  convocacao: ["nome", "tipo", "hemocentro"],
  respostaSimComLink: ["link"],
} as const;

export type MensagemTemplateKind = keyof typeof MENSAGEM_TEMPLATE_VARS;

/** Tamanho máximo de uma mensagem de WhatsApp (folga sobre o limite prático de ~4096 caracteres do provedor). */
export const MENSAGEM_TEMPLATE_MAX = 1000;

/** Vazio (string ou só espaço) sempre vira null (= padrão): nunca manda mensagem em branco. */
export function normalizarTemplate(texto: string | null | undefined): string | null {
  const t = texto?.trim();
  return t ? t : null;
}

/**
 * Problema no texto (variável fora do permitido, caractere invisível/bidi ou tamanho) ou null se ok.
 * `texto` já deve vir de `normalizarTemplate` (null não é validado: siginifica "usar o padrão").
 */
export function mensagemTemplateProblema(kind: MensagemTemplateKind, texto: string): string | null {
  if (texto.length > MENSAGEM_TEMPLATE_MAX) return `Texto maior que ${MENSAGEM_TEMPLATE_MAX} caracteres`;
  if (HIDDEN_CHARS_RE.test(texto)) return "Texto com caractere invisível não permitido";
  const allowed = MENSAGEM_TEMPLATE_VARS[kind];
  const unknown = unknownVars(texto, allowed);
  if (unknown.length) {
    const list = allowed.map((v) => `{${v}}`).join(", ");
    return `Variável não permitida: ${unknown.map((v) => `{${v}}`).join(", ")}. Permitidas: ${list}`;
  }
  return null;
}
