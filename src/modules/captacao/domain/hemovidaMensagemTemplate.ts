/**
 * Textos de WhatsApp personalizáveis por empresa (convocação por estoque crítico, resposta SIM com o link de agendamento e
 * resposta ao NÃO, que pergunta se o doador quer continuar recebendo convocações).
 * Reusa o tokenizer genérico de captacaoEmailTemplate.ts (não é exclusivo de e-mail: só `{variavel}` em minúsculas, de um
 * conjunto fechado por mensagem). null = texto padrão (TEMPLATE_CONVOCACAO / textoResposta).
 * Na resposta NÃO a empresa edita só o PREÂMBULO: o sistema sempre acrescenta a pergunta fixa de permanência
 * (SUFIXO_RESPOSTA_NAO_FIXO, convocacaoRespostaTexto.ts), que é o que define o sentido de SIM/NÃO. Por isso o preâmbulo não precisa
 * (nem deve) conter SIM/NÃO; segue sem variáveis e sem URL.
 */
import { HIDDEN_CHARS_RE, LITERAL_URL_RE, unknownVars } from "./captacaoEmailTemplate.ts";

export const MENSAGEM_TEMPLATE_VARS = {
  convocacao: ["nome", "tipo", "hemocentro"],
  respostaSimComLink: ["link"],
  respostaNao: [],
} as const;

export type MensagemTemplateKind = keyof typeof MENSAGEM_TEMPLATE_VARS;

/** Tamanho máximo de uma mensagem de WhatsApp (folga sobre o limite prático de ~4096 caracteres do provedor). */
export const MENSAGEM_TEMPLATE_MAX = 1000;

/** Regras específicas de um tipo de mensagem, aplicadas depois das genéricas (null = ok). */
const REGRAS_EXTRAS: Readonly<Partial<Record<MensagemTemplateKind, (texto: string) => string | null>>> = {
  // preâmbulo da resposta ao NÃO: sem link (o sentido de SIM/NÃO vem do sufixo fixo, não deste texto)
  respostaNao: (texto) => (LITERAL_URL_RE.test(texto) ? "Não use endereços (http://, www., mailto:, tel:) neste texto" : null),
};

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
  const allowed: readonly string[] = MENSAGEM_TEMPLATE_VARS[kind];
  const unknown = unknownVars(texto, allowed);
  if (unknown.length) {
    const list = allowed.length ? allowed.map((v) => `{${v}}`).join(", ") : "nenhuma";
    return `Variável não permitida: ${unknown.map((v) => `{${v}}`).join(", ")}. Permitidas: ${list}`;
  }
  return REGRAS_EXTRAS[kind]?.(texto) ?? null;
}
