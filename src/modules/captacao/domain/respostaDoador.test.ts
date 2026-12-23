import { describe, expect, it } from "vitest";
import { PALAVRAS_COMANDO, PALAVRAS_PARAR, classificarResposta, palavrasComando, tokensResposta } from "./respostaDoador.ts";

describe("tokensResposta", () => {
  it("NFC, minúsculas, sem acento, sem pontuação; emojis viram a intenção", () => {
    expect(tokensResposta("  NÃO, obrigado!!! ")).toEqual(["nao", "obrigado"]);
    expect(tokensResposta("Não")).toEqual(["nao"]);
    expect(tokensResposta("👍🏽")).toEqual(["sim"]);
    expect(tokensResposta("👎")).toEqual(["nao"]);
    expect(tokensResposta("🛑")).toEqual(["parar"]);
    expect(tokensResposta("❤️🙂")).toEqual([]);
    expect(tokensResposta(null as unknown as string)).toEqual([]);
  });

  it("NFKC (largura cheia, alfanumérico matemático) e formatação invisível (\\p{Cf}) apagada, não separadora", () => {
    expect(tokensResposta("ＳＩＭ")).toEqual(["sim"]);
    expect(tokensResposta("\u{1D40D}\u{1D400}\u{1D40E}")).toEqual(["nao"]); // 𝐍𝐀𝐎
    expect(tokensResposta("SI\u00ADM")).toEqual(["sim"]);
    expect(tokensResposta("pa\u200brar")).toEqual(["parar"]);
    expect(tokensResposta("Não\u2063")).toEqual(["nao"]);
  });
});

describe("classificarResposta", () => {
  it.each([
    // SIM
    ["sim", "SIM"], ["Sim!", "SIM"], ["S", "SIM"], ["quero", "SIM"], ["Pode sim", "SIM"], ["claro", "SIM"],
    ["positivo", "SIM"], ["👍", "SIM"], ["👍🏻", "SIM"], ["✅", "SIM"], ["Sim, quero doar", "SIM"],
    // NAO
    ["não", "NAO"], ["nao", "NAO"], ["NÃO", "NAO"], ["n", "NAO"], ["agora não", "NAO"], ["Não quero", "NAO"],
    ["negativo", "NAO"], ["👎", "NAO"], ["❌", "NAO"],
    // PARAR
    ["parar", "PARAR"], ["PARE", "PARAR"], ["sair", "PARAR"], ["cancelar", "PARAR"], ["STOP", "PARAR"], ["🛑", "PARAR"],
    // prioridade PARAR > NAO > SIM
    ["não, pode parar", "PARAR"], ["sim, mas quero sair da lista", "PARAR"],
    // ambíguo: negativa vence afirmativa (lado conservador, sem link para quem hesitou; ver o cabeçalho do módulo)
    ["sim, mas não hoje", "NAO"], ["👍 👎", "NAO"],
    // afirmativas comuns e recusa "nunca"
    ["ok", "SIM"], ["Ok!", "SIM"], ["okay", "SIM"], ["Aceito", "SIM"], ["bora", "SIM"], ["vamos", "SIM"], ["ok, mas não posso", "NAO"], ["nunca", "NAO"],
    // Unicode disfarçado também é entendido
    ["ＳＩＭ", "SIM"], ["N\u00ADÃO", "NAO"], ["\u{1D412}\u{1D413}\u{1D40E}\u{1D40F}", "PARAR"],
    // INDEFINIDO
    ["", "INDEFINIDO"], ["   ", "INDEFINIDO"], ["talvez", "INDEFINIDO"], ["qual o endereço?", "INDEFINIDO"],
    ["simone", "INDEFINIDO"], ["nada", "INDEFINIDO"], ["parado", "INDEFINIDO"], ["❤️", "INDEFINIDO"],
  ] as const)("%j => %s", (texto, esperado) => {
    expect(classificarResposta(texto)).toBe(esperado);
  });
});

describe("palavrasComando", () => {
  it("PALAVRAS_COMANDO = o vocabulário do classificador para SIM forte, NAO e PARAR (afirmativas fracas de fora)", () => {
    expect([...PALAVRAS_COMANDO]).toEqual(["sim", "s", "nao", "n", "negativo", "nunca", ...PALAVRAS_PARAR]);
    for (const p of PALAVRAS_COMANDO) expect(classificarResposta(p), p).not.toBe("INDEFINIDO");
    for (const fraca of ["quero", "pode", "claro", "positivo", "ok", "okay", "aceito", "bora", "vamos"]) {
      expect(classificarResposta(fraca)).toBe("SIM");
      expect(PALAVRAS_COMANDO.has(fraca), fraca).toBe(false);
    }
  });

  it("acha por token inteiro, normalizado (acento/caixa/pontuação), sem repetir, na ordem de aparição", () => {
    expect(palavrasComando("Responda SIM ou NÃO. Não? sim!")).toEqual(["sim", "nao"]);
    expect(palavrasComando("Para sair, mande PARE ou Stop.")).toEqual(["sair", "pare", "stop"]);
    expect(palavrasComando("Cancelar? PARAR")).toEqual(["cancelar", "parar"]);
  });

  it("substring não conta", () => {
    expect(palavrasComando("Simone, obrigado pela atenção; nada a declarar. Parará? Assim, campanha nacional, uma parada.")).toEqual([]);
  });

  it("s/n sozinhos são comando (o classificador os entende como SIM/NAO)", () => {
    expect(palavrasComando("Responda s ou n")).toEqual(["s", "n"]);
  });

  it("acha a palavra soletrada em pedaços curtos separados por espaço/pontuação", () => {
    expect(palavrasComando("S.I.M")).toEqual(["s", "sim"]);
    expect(palavrasComando("N A O")).toEqual(["n", "nao"]);
    expect(palavrasComando("pa ra r")).toEqual(["parar"]);
    expect(palavrasComando("C-A-N-C-E-L-A-R")).toEqual(["cancelar", "n"]);
    expect(palavrasComando("Obrigado a S I M")).toEqual(["s", "sim"]);
  });

  it("palavras comuns vizinhas não se juntam em comando (pedaço maior que 2 letras interrompe)", () => {
    expect(palavrasComando("Par e ímpar; cuide de si mesmo; para ir")).toEqual([]);
  });

  it("emoji não vira palavra de comando (num texto enviado não é instrução)", () => {
    expect(palavrasComando("Combinado! 👍 🛑 ❌")).toEqual([]);
  });
});
