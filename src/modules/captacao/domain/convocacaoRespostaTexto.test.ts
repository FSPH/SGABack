import { describe, expect, it } from "vitest";
import { LINK_VALIDADE_DIAS } from "./convocacaoAgenda.ts";
import { TIPOS_RESPOSTA } from "./convocacaoConversa.ts";
import { textoResposta } from "./convocacaoRespostaTexto.ts";

describe("textoResposta", () => {
  it("todo tipo de resposta tem texto próprio, sem placeholder nem dado do doador", () => {
    const textos = TIPOS_RESPOSTA.map((t) => textoResposta(t));
    for (const t of textos) {
      expect(t.trim().length).toBeGreaterThan(10);
      expect(t).not.toMatch(/[{}]/);
    }
    expect(new Set(textos).size).toBe(TIPOS_RESPOSTA.length);
    expect(textoResposta("REFORMULE")).toMatch(/PARAR/);
  });

  it("RESPOSTA_SIM com link: leva o link e a validade; SEM_AGENDA com a vitrine leva a URL da vitrine", () => {
    const sim = textoResposta("RESPOSTA_SIM", "https://site/#/agendar/a?empresa=e&cv=TOKEN");
    expect(sim).toContain("https://site/#/agendar/a?empresa=e&cv=TOKEN");
    expect(sim).toContain(`${LINK_VALIDADE_DIAS} dias`);
    // o link leva ao prefill com dados do doador: aviso de que é pessoal, em linha própria (nada colado na URL)
    expect(sim).toContain("https://site/#/agendar/a?empresa=e&cv=TOKEN\nEste link é pessoal, não compartilhe.");
    expect(textoResposta("RESPOSTA_SIM_SEM_AGENDA", "https://site/#/agendar?empresa=e")).toContain("https://site/#/agendar?empresa=e");
  });

  it("link vazio/nulo cai no texto sem URL; tipos sem URL ignoram o link", () => {
    expect(textoResposta("RESPOSTA_SIM", null)).toBe(textoResposta("RESPOSTA_SIM"));
    expect(textoResposta("RESPOSTA_SIM_SEM_AGENDA", "")).toBe(textoResposta("RESPOSTA_SIM_SEM_AGENDA"));
    expect(textoResposta("RESPOSTA_NAO", "https://x")).toBe(textoResposta("RESPOSTA_NAO"));
  });

  it("template customizado da RESPOSTA_SIM com link; nulo/ausente usa o padrão; outros tipos ignoram o template", () => {
    const custom = textoResposta("RESPOSTA_SIM", "https://x/link", "Oba, agende aqui: {link}");
    expect(custom).toBe("Oba, agende aqui: https://x/link");
    expect(textoResposta("RESPOSTA_SIM", "https://x/link", null)).toBe(textoResposta("RESPOSTA_SIM", "https://x/link"));
    expect(textoResposta("RESPOSTA_SIM_SEM_AGENDA", "https://x/link", "Oba, agende aqui: {link}")).toBe(
      textoResposta("RESPOSTA_SIM_SEM_AGENDA", "https://x/link"),
    );
  });
});
