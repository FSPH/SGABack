import { describe, expect, it } from "vitest";
import { TIPOS_RESPOSTA } from "./convocacaoConversa.ts";
import { textoResposta } from "./convocacaoRespostaTexto.ts";

describe("textoResposta", () => {
  it("todo tipo de resposta tem texto próprio, sem placeholder nem dado do doador", () => {
    const textos = TIPOS_RESPOSTA.map(textoResposta);
    for (const t of textos) {
      expect(t.trim().length).toBeGreaterThan(10);
      expect(t).not.toMatch(/[{}]/);
    }
    expect(new Set(textos).size).toBe(TIPOS_RESPOSTA.length);
    expect(textoResposta("REFORMULE")).toMatch(/PARAR/);
  });
});
