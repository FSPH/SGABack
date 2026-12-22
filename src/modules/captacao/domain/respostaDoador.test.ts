import { describe, expect, it } from "vitest";
import { classificarResposta, tokensResposta } from "./respostaDoador.ts";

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
    // INDEFINIDO
    ["", "INDEFINIDO"], ["   ", "INDEFINIDO"], ["talvez", "INDEFINIDO"], ["qual o endereço?", "INDEFINIDO"],
    ["simone", "INDEFINIDO"], ["nada", "INDEFINIDO"], ["parado", "INDEFINIDO"], ["❤️", "INDEFINIDO"],
  ] as const)("%j => %s", (texto, esperado) => {
    expect(classificarResposta(texto)).toBe(esperado);
  });
});
