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

  describe("respostaNao", () => {
    it("preâmbulo livre: não precisa conter SIM/NÃO, a pergunta fixa vem do sistema", () => {
      expect(mensagemTemplateProblema("respostaNao", "Tudo bem, a gente entende!")).toBeNull();
      expect(mensagemTemplateProblema("respostaNao", "Sem problema. Obrigado por avisar.")).toBeNull();
    });

    it("preâmbulo redundante (repete a pergunta SIM/NÃO) é aceito de propósito — não é o uso recomendado, só não é bloqueado", () => {
      expect(mensagemTemplateProblema("respostaNao", "Quer continuar recebendo? Responda SIM ou NÃO.")).toBeNull();
    });

    it("rejeita URL literal", () => {
      for (const t of ["Tudo bem! https://x.org", "Sem problema, veja www.x.org", "Obrigado! tel:123", "Obrigado! mailto:a@b"]) {
        expect(mensagemTemplateProblema("respostaNao", t)).toMatch(/Não use endereços/);
      }
    });

    it("URL: só esquemas/prefixos explícitos são barrados; menção a 'site' ou domínio escrito por extenso não é falso-positivo", () => {
      expect(mensagemTemplateProblema("respostaNao", "Tudo bem! Veja nosso site.")).toBeNull();
      expect(mensagemTemplateProblema("respostaNao", "Tudo bem! HTTPS://x.org")).toMatch(/Não use endereços/);
      expect(mensagemTemplateProblema("respostaNao", "Tudo bem! WWW.x.org")).toMatch(/Não use endereços/);
      expect(mensagemTemplateProblema("respostaNao", "Tudo bem! http://x")).toMatch(/Não use endereços/);
    });

    it("rejeita qualquer variável (lista vazia)", () => {
      const p = mensagemTemplateProblema("respostaNao", "Oi {x}, tudo bem!");
      expect(p).toMatch(/Variável não permitida: \{x\}/);
      expect(p).toMatch(/Permitidas: nenhuma/);
    });

    it("checagens genéricas valem também (tamanho, invisível)", () => {
      expect(mensagemTemplateProblema("respostaNao", "Tudo bem! " + "a".repeat(MENSAGEM_TEMPLATE_MAX))).toMatch(/maior que/);
      expect(mensagemTemplateProblema("respostaNao", "Tudo\u200b bem!")).toMatch(/invisível/);
      expect(mensagemTemplateProblema("respostaNao", "a".repeat(MENSAGEM_TEMPLATE_MAX))).toBeNull();
    });
  });
});
