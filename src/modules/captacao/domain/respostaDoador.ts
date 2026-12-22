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

const PALAVRAS_PARAR: ReadonlySet<string> = new Set(["parar", "pare", "sair", "cancelar", "stop"]);
/** "agora não" e "não quero" caem no token "nao" (o "quero" perde para a prioridade NAO > SIM). */
const PALAVRAS_NAO: ReadonlySet<string> = new Set(["nao", "n", "negativo", "nunca"]);
const PALAVRAS_SIM: ReadonlySet<string> = new Set(["sim", "s", "quero", "pode", "claro", "positivo", "ok", "okay", "aceito", "bora", "vamos"]);

/** Emojis comuns => palavra da intenção (antes de remover os símbolos). Modificadores de tom de pele/variação caem na limpeza. */
const EMOJIS: ReadonlyArray<readonly [RegExp, string]> = [
  [/[\u{1F44D}\u{1F44C}\u{2705}\u{2714}\u{1F64B}\u{1F4AA}]/gu, " sim "], // 👍 👌 ✅ ✔ 🙋 💪
  [/[\u{1F44E}\u{274C}\u{274E}\u{1F645}]/gu, " nao "], // 👎 ❌ ❎ 🙅
  [/[\u{1F6D1}\u{26D4}\u{1F6AB}]/gu, " parar "], // 🛑 ⛔ 🚫
];

/** Texto normalizado em tokens (minúsculas, sem acento/pontuação/emoji). Exportada para teste. */
export function tokensResposta(textoCru: string): string[] {
  let t = String(textoCru ?? "").normalize("NFC");
  for (const [re, palavra] of EMOJIS) t = t.replace(re, palavra);
  return t
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "") // acentos
    .replace(/[^\p{L}\p{N}]+/gu, " ") // pontuação, emojis restantes, espaços
    .trim()
    .split(" ")
    .filter(Boolean);
}

export function classificarResposta(textoCru: string): Classificacao {
  const tokens = tokensResposta(textoCru);
  const tem = (palavras: ReadonlySet<string>) => tokens.some((t) => palavras.has(t));
  if (tem(PALAVRAS_PARAR)) return "PARAR";
  if (tem(PALAVRAS_NAO)) return "NAO";
  if (tem(PALAVRAS_SIM)) return "SIM";
  return "INDEFINIDO";
}
