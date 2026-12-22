import { describe, expect, it } from "vitest";
import { MENSAGEM_TEMPLATE_MAX, mensagemTemplateProblema, normalizarTemplate } from "./hemovidaMensagemTemplate.ts";

describe("normalizarTemplate", () => {
  it("vazio, só espaço, undefined e null viram null; o resto vem sem as bordas", () => {
    expect(normalizarTemplate("")).toBeNull();
    expect(normalizarTemplate("   ")).toBeNull();
    expect(normalizarTemplate(undefined)).toBeNull();
    expect(normalizarTemplate(null)).toBeNull();
    expect(normalizarTemplate("  Olá {nome}  ")).toBe("Olá {nome}");
  });
});

describe("mensagemTemplateProblema", () => {
  it("texto com só variáveis permitidas não tem problema", () => {
    expect(mensagemTemplateProblema("convocacao", "Oi {nome}, falta {tipo} no {hemocentro}")).toBeNull();
    expect(mensagemTemplateProblema("respostaSimComLink", "Agende: {link}")).toBeNull();
  });

  it("variável fora do conjunto da mensagem é rejeitada, com a lista das permitidas", () => {
    const p = mensagemTemplateProblema("convocacao", "Oi {nome}, acesse {link}");
    expect(p).toMatch(/\{link\}/);
    expect(p).toMatch(/\{nome\}, \{tipo\}, \{hemocentro\}/);
    expect(mensagemTemplateProblema("respostaSimComLink", "Oi {nome}: {link}")).toMatch(/\{nome\}/);
  });

  it("caractere invisível é rejeitado", () => {
    expect(mensagemTemplateProblema("convocacao", "Oi​ {nome}")).toMatch(/invisível/);
  });

  it("texto maior que o limite é rejeitado", () => {
    expect(mensagemTemplateProblema("convocacao", "a".repeat(MENSAGEM_TEMPLATE_MAX + 1))).toMatch(/maior que/);
    expect(mensagemTemplateProblema("convocacao", "a".repeat(MENSAGEM_TEMPLATE_MAX))).toBeNull();
  });
});
