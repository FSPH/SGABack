/**
 * Textos de WhatsApp personalizáveis por empresa: a convocação por estoque crítico e as respostas automáticas da conversa (SIM com o
 * link de agendamento, SIM sem a agenda da convocação, NÃO com a pergunta de permanência, permanência confirmada e bloqueio
 * confirmado).
 * Reusa o tokenizer genérico de captacaoEmailTemplate.ts (não é exclusivo de e-mail: só `{variavel}` em minúsculas, de um
 * conjunto fechado por mensagem). null = texto padrão (TEMPLATE_CONVOCACAO / textoResposta).
 * Nas respostas com sufixo fixo (NÃO, permanência mantida, bloqueio) a empresa edita só o PREÂMBULO: o sistema sempre acrescenta o
 * sufixo (convocacaoRespostaTexto.ts), que define o sentido de SIM/NÃO, a instrução do PARAR e o aviso do bloqueio. Por isso esses
 * preâmbulos seguem curtos (PREAMBULO_MAX, poucas quebras de linha), sem variáveis e sem URL; os da permanência mantida e do bloqueio também não podem ter palavra de comando
 * (PALAVRAS_COMANDO), que daria ao doador uma instrução conflitante com a do sufixo. O preâmbulo do NÃO aceita SIM/NÃO de propósito
 * (a pergunta logo depois é a mesma).
 */
import { HIDDEN_CHARS_RE, LITERAL_URL_RE, unknownVars, usedVars } from "./captacaoEmailTemplate.ts";
import { palavrasComando } from "./respostaDoador.ts";

export const MENSAGEM_TEMPLATE_VARS = {
  convocacao: ["nome", "tipo", "hemocentro"],
  respostaSimComLink: ["link"],
  respostaSimSemAgenda: ["link"],
  respostaNao: [],
  permanenciaMantida: [],
  confirmaBloqueio: [],
} as const;

export type MensagemTemplateKind = keyof typeof MENSAGEM_TEMPLATE_VARS;

/** Tamanho máximo de uma mensagem de WhatsApp (folga sobre o limite prático de ~4096 caracteres do provedor). */
export const MENSAGEM_TEMPLATE_MAX = 1000;

/**
 * Teto dos preâmbulos com sufixo fixo (bem abaixo do MENSAGEM_TEMPLATE_MAX, que é o teto da coluna). O sufixo carrega a instrução
 * de SIM/NÃO/PARAR e o aviso do bloqueio: preâmbulo longo empurra esse sufixo para baixo do "Ler mais" do WhatsApp e o doador não o
 * lê. 300 é ~3x o maior preâmbulo padrão (~100) e, somado ao maior sufixo (~110), fica em ~410, dentro do que o WhatsApp mostra
 * sem recolher.
 */
export const PREAMBULO_MAX = 300;
/** Quebras de linha num preâmbulo: no total e seguidas (linhas em branco também empurram o sufixo para fora da tela). */
export const PREAMBULO_MAX_QUEBRAS = 3;
export const PREAMBULO_MAX_QUEBRAS_SEGUIDAS = 2;

// \r\n conta como UMA quebra: é trocado por \n antes de contar
const QUEBRA_RE = /[\n\r\v\f\u0085\u2028\u2029]/g;
// só espaço entre as quebras ainda conta como "seguidas" (linha de espaços também é linha em branco)
const QUEBRAS_SEGUIDAS_RE = new RegExp(
  String.raw`(?:[\n\r\v\f\u0085\u2028\u2029][^\S\n\r\v\f\u0085\u2028\u2029]*){${PREAMBULO_MAX_QUEBRAS_SEGUIDAS + 1}}`,
);

/** Mensagens cujo texto editável é só o preâmbulo de um sufixo fixo (convocacaoRespostaTexto.ts). */
const KINDS_COM_SUFIXO: ReadonlySet<MensagemTemplateKind> = new Set(["respostaNao", "permanenciaMantida", "confirmaBloqueio"]);

/** Tamanho máximo do texto de um tipo de mensagem (o que a tela usa no contador). */
export const mensagemTemplateMax = (kind: MensagemTemplateKind): number =>
  KINDS_COM_SUFIXO.has(kind) ? PREAMBULO_MAX : MENSAGEM_TEMPLATE_MAX;

const preambuloCurto = (textoCru: string): string | null => {
  if (textoCru.length > PREAMBULO_MAX) return `Texto maior que ${PREAMBULO_MAX} caracteres`;
  const texto = textoCru.replace(/\r\n/g, "\n");
  if (QUEBRAS_SEGUIDAS_RE.test(texto)) return `Texto com mais de ${PREAMBULO_MAX_QUEBRAS_SEGUIDAS} quebras de linha seguidas`;
  if ((texto.match(QUEBRA_RE)?.length ?? 0) > PREAMBULO_MAX_QUEBRAS) return `Texto com mais de ${PREAMBULO_MAX_QUEBRAS} quebras de linha`;
  return null;
};

const semUrl = (texto: string): string | null =>
  LITERAL_URL_RE.test(texto) ? "Não use endereços (http://, www., mailto:, tel:) neste texto" : null;

const semPalavraDeComando = (texto: string): string | null => {
  const achadas = palavrasComando(texto);
  return achadas.length
    ? `Não use palavras de comando (${achadas.map((p) => p.toUpperCase()).join(", ")}) neste texto: a instrução ao doador já vem na parte fixa da mensagem`
    : null;
};

/** Preâmbulo de sufixo fixo: curto e sem link (o sentido de SIM/NÃO vem do sufixo, não deste texto). */
const preambulo = (texto: string): string | null => preambuloCurto(texto) ?? semUrl(texto);

/** Preâmbulo que antecede uma instrução fixa ao doador: também sem palavra de comando. */
const preambuloDeInstrucao = (texto: string): string | null => preambulo(texto) ?? semPalavraDeComando(texto);

/** SIM com link: sem {link} o doador aceita doar e nunca recebe o endereço de agendamento. */
const exigeLink = (texto: string): string | null =>
  usedVars(texto, ["link"]).includes("link") ? null : "O texto precisa ter {link}: é por ele que o doador agenda.";

/** Regras específicas de um tipo de mensagem, aplicadas depois das genéricas (null = ok). */
const REGRAS_EXTRAS: Readonly<Partial<Record<MensagemTemplateKind, (texto: string) => string | null>>> = {
  respostaSimComLink: exigeLink,
  respostaNao: preambulo,
  permanenciaMantida: preambuloDeInstrucao,
  confirmaBloqueio: preambuloDeInstrucao,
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
