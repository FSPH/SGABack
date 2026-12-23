/**
 * Classificação da resposta livre do doador à convocação por WhatsApp (regra pura, sem I/O).
 *  - Normaliza: NFC, emojis de joinha/positivo/negativo viram a palavra da intenção, minúsculas, sem acento, sem pontuação.
 *  - Casa por PALAVRA inteira (token), nunca por substring ("simone" não é "sim", "nada" não é "n").
 *  - Prioridade PARAR > NAO > SIM: quem pede para parar é sempre atendido (LGPD/opt-out), e qualquer negativa vence uma afirmativa.
 *    Ex.: "não, pode parar" => PARAR; "sim, mas não hoje" => NAO. Mensagens com sinal conflitante caem no lado conservador:
 *    não emitimos link de agendamento para quem hesitou; a pergunta de permanência que segue a recusa ainda deixa o doador ficar.
 *  - Nada reconhecido => INDEFINIDO (a conversa pede para reformular uma única vez).
 */

export const CLASSIFICACOES = ["SIM", "NAO", "PARAR", "INDEFINIDO"] as const;
export type Classificacao = (typeof CLASSIFICACOES)[number];

export const PALAVRAS_PARAR: ReadonlySet<string> = new Set(["parar", "pare", "sair", "cancelar", "stop"]);
/** "agora não" e "não quero" caem no token "nao" (o "quero" perde para a prioridade NAO > SIM). */
const PALAVRAS_NAO: ReadonlySet<string> = new Set(["nao", "n", "negativo", "nunca"]);
/** Afirmativas inequívocas: o doador as usa como resposta e quase nunca aparecem num texto comum. */
const PALAVRAS_SIM_FORTES: ReadonlySet<string> = new Set(["sim", "s"]);
/** Afirmativas que o classificador aceita, mas são comuns em qualquer frase ("pode", "claro", "quero agradecer"...). */
const PALAVRAS_SIM_FRACAS: ReadonlySet<string> = new Set(["quero", "pode", "claro", "positivo", "ok", "okay", "aceito", "bora", "vamos"]);
const PALAVRAS_SIM: ReadonlySet<string> = new Set([...PALAVRAS_SIM_FORTES, ...PALAVRAS_SIM_FRACAS]);

/** Emojis comuns => palavra da intenção (antes de remover os símbolos). Modificadores de tom de pele/variação caem na limpeza. */
const EMOJIS: ReadonlyArray<readonly [RegExp, string]> = [
  [/[\u{1F44D}\u{1F44C}\u{2705}\u{2714}\u{1F64B}\u{1F4AA}]/gu, " sim "], // 👍 👌 ✅ ✔ 🙋 💪
  [/[\u{1F44E}\u{274C}\u{274E}\u{1F645}]/gu, " nao "], // 👎 ❌ ❎ 🙅
  [/[\u{1F6D1}\u{26D4}\u{1F6AB}]/gu, " parar "], // 🛑 ⛔ 🚫
];

/**
 * Minúsculas, sem acento/pontuação/emoji, em tokens (sem traduzir emoji em intenção). NFKC antes do NFD: letras de largura cheia
 * ("ＳＩＭ") e alfanuméricos matemáticos viram as letras comuns. Formatação invisível (\p{Cf}: hífen suave, largura zero, bidi) é
 * apagada, não vira separador: "SI\u00ADM" é "sim".
 */
function tokenizar(texto: string): string[] {
  return texto
    .replace(/\p{Cf}/gu, "")
    .normalize("NFKC")
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "") // acentos
    .replace(/[^\p{L}\p{N}]+/gu, " ") // pontuação, emojis restantes, espaços
    .trim()
    .split(" ")
    .filter(Boolean);
}

/** Texto normalizado em tokens (minúsculas, sem acento/pontuação/emoji). Exportada para teste. */
export function tokensResposta(textoCru: string): string[] {
  let t = String(textoCru ?? "").normalize("NFC");
  for (const [re, palavra] of EMOJIS) t = t.replace(re, palavra);
  return tokenizar(t);
}

/**
 * Palavras que o doador usa como comando na conversa: as mesmas do classificador (NÃO e PARAR inteiros; do SIM só as fortes, as
 * fracas dariam falso positivo em qualquer frase). Textos personalizados que ficam ANTES de uma instrução fixa não podem contê-las:
 * dariam ao doador uma instrução conflitante com a do sistema.
 */
export const PALAVRAS_COMANDO: ReadonlySet<string> = new Set([...PALAVRAS_SIM_FORTES, ...PALAVRAS_NAO, ...PALAVRAS_PARAR]);

const MAIOR_PALAVRA_COMANDO = Math.max(...[...PALAVRAS_COMANDO].map((p) => p.length));
/** Pedaço curto o bastante para ser parte de uma palavra soletrada ("S.I.M", "S I M", "SI M", "N.A.O"). */
const PEDACO_MAX = 2;

/**
 * Palavras de comando (token inteiro, normalizado; únicas, na ordem de aparição) presentes no texto, inclusive soletradas em
 * pedaços curtos separados por espaço/pontuação. Palavras comuns não se juntam (pedaço de até 2 letras): "par e ímpar" não é "pare".
 * Emoji não conta: num texto enviado ao doador ele não é instrução de resposta.
 */
export function palavrasComando(texto: string): string[] {
  const tokens = tokenizar(String(texto ?? "").normalize("NFC"));
  const achadas = new Set<string>();
  tokens.forEach((token, i) => {
    if (PALAVRAS_COMANDO.has(token)) achadas.add(token);
    if (token.length > PEDACO_MAX) return;
    let junto = token;
    for (let j = i + 1; j < tokens.length && tokens[j].length <= PEDACO_MAX && junto.length < MAIOR_PALAVRA_COMANDO; j++) {
      junto += tokens[j];
      if (PALAVRAS_COMANDO.has(junto)) achadas.add(junto);
    }
  });
  return [...achadas];
}

export function classificarResposta(textoCru: string): Classificacao {
  const tokens = tokensResposta(textoCru);
  const tem = (palavras: ReadonlySet<string>) => tokens.some((t) => palavras.has(t));
  if (tem(PALAVRAS_PARAR)) return "PARAR";
  if (tem(PALAVRAS_NAO)) return "NAO";
  if (tem(PALAVRAS_SIM)) return "SIM";
  return "INDEFINIDO";
}
