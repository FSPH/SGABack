import { describe, expect, it } from "vitest";
import {
  MENSAGEM_TEMPLATE_MAX,
  PREAMBULO_MAX,
  mensagemTemplateMax,
  mensagemTemplateProblema,
  normalizarTemplate,
} from "./hemovidaMensagemTemplate.ts";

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

  it("respostaSimComLink exige {link} (decisão do produto); respostaSimSemAgenda não", () => {
    expect(mensagemTemplateProblema("respostaSimComLink", "Que bom! Agende com a gente.")).toBe(
      "O texto precisa ter {link}: é por ele que o doador agenda.",
    );
    expect(mensagemTemplateProblema("respostaSimComLink", "Que bom! Agende: {link}")).toBeNull();
    expect(mensagemTemplateProblema("respostaSimSemAgenda", "Procure o hemocentro.")).toBeNull();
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
    });
  });

  describe("respostaSimSemAgenda", () => {
    it("texto livre com {link} opcional (vitrine); outras variáveis são rejeitadas", () => {
      expect(mensagemTemplateProblema("respostaSimSemAgenda", "Escolha outra agenda: {link}")).toBeNull();
      expect(mensagemTemplateProblema("respostaSimSemAgenda", "Procure o hemocentro. Responda SIM se quiser.")).toBeNull();
      expect(mensagemTemplateProblema("respostaSimSemAgenda", "Oi {nome}: {link}")).toMatch(/Variável não permitida: \{nome\}. Permitidas: \{link\}/);
    });
  });

  describe.each(["permanenciaMantida", "confirmaBloqueio"] as const)("%s (preâmbulo antes de uma instrução fixa)", (kind) => {
    it("preâmbulo livre sem palavra de comando é aceito", () => {
      expect(mensagemTemplateProblema(kind, "Combinado, obrigado pela atenção!")).toBeNull();
      // substring e emoji não contam
      expect(mensagemTemplateProblema(kind, "Obrigado, Simone! 👍")).toBeNull();
    });

    it("rejeita palavra de comando como token inteiro (qualquer caixa/acento), listando as encontradas", () => {
      for (const [texto, achadas] of [
        ["Responda SIM para continuar", "SIM"],
        ["Tudo bem, não se preocupe", "NAO"],
        ["Se quiser, responda nao", "NAO"],
        ["Mande PARAR ou sair", "PARAR, SAIR"],
        ["pare, cancelar, stop", "PARE, CANCELAR, STOP"],
      ] as const) {
        expect(mensagemTemplateProblema(kind, texto), texto).toBe(
          `Não use palavras de comando (${achadas}) neste texto: a instrução ao doador já vem na parte fixa da mensagem`,
        );
      }
    });

    it("cada palavra de comando, sozinha, é rejeitada em minúscula, MAIÚSCULA, Capitalizada e com acento (inclusive decomposto)", () => {
      const variantes = (p: string) => [p, p.toUpperCase(), p[0].toUpperCase() + p.slice(1)];
      for (const palavra of ["sim", "nao", "parar", "pare", "sair", "cancelar", "stop"]) {
        for (const v of variantes(palavra)) {
          expect(mensagemTemplateProblema(kind, `Obrigado. ${v}.`), v).toMatch(new RegExp(`palavras de comando \\(${palavra.toUpperCase()}\\)`));
        }
      }
      // acento: composto (NFC), decomposto (NFD) e em caixa mista viram o mesmo token "nao"; "sím" também é "sim"
      for (const v of ["não", "NÃO", "Não", "não", "NÃO", "nÃo", "sím"]) {
        expect(mensagemTemplateProblema(kind, `Tudo bem, ${v} se preocupe`), v).toMatch(/palavras de comando/);
      }
    });

    it("rejeita o vocabulário inteiro do classificador (S, N, NEGATIVO, NUNCA), soletrado e com truque Unicode", () => {
      for (const t of [
        "Obrigado. S.I.M",
        "Obrigado. S I M",
        "Obrigado. SI M",
        "Ok, N.A.O",
        "P-A-R-A-R se quiser",
        "NUNCA esqueceremos",
        "Resposta: negativo",
        "Responda S",
        "Responda n",
        "Obrigado. ＳＩＭ",
        "Obrigado. \u{1D412}\u{1D408}\u{1D40C}", // 𝐒𝐈𝐌 (alfanumérico matemático)
        "Obrigado. SI\u00ADM", // hífen suave no meio
        "Obrigado. pa\u2063rar", // separador invisível (Cf) fora do HIDDEN_CHARS_RE
      ]) {
        expect(mensagemTemplateProblema(kind, t), t).toMatch(/palavras de comando/);
      }
    });

    it("afirmativas fracas do classificador (pode, claro, ok, vamos...) ficam de fora de propósito", () => {
      expect(mensagemTemplateProblema(kind, "Pode contar com a gente, claro! Ok, vamos juntos; quero agradecer.")).toBeNull();
    });

    it("aceita palavras que só CONTÊM uma palavra de comando (substring não é token)", () => {
      for (const t of [
        "Obrigado, Simone!",
        "Campanha nacional de doação",
        "Fazemos isso assim, com carinho",
        "Simpatia e simplicidade",
        "Uma parada rápida",
        "Eles sairam cedo",
        "Evento cancelado ontem",
        "Paredes pintadas",
        "Stopover no aeroporto",
        "Par e ímpar",
        "Cuide de si mesmo",
      ]) {
        expect(mensagemTemplateProblema(kind, t), t).toBeNull();
      }
    });

    it("rejeita URL literal (antes da checagem de palavra de comando)", () => {
      for (const t of ["Combinado! https://x.org", "Veja www.x.org", "tel:123", "mailto:a@b"]) {
        expect(mensagemTemplateProblema(kind, t)).toMatch(/Não use endereços/);
      }
      expect(mensagemTemplateProblema(kind, "SIM https://x.org")).toMatch(/Não use endereços/);
    });

    it("rejeita qualquer variável e vale o tamanho/invisível", () => {
      expect(mensagemTemplateProblema(kind, "Oi {link}")).toMatch(/Permitidas: nenhuma/);
      expect(mensagemTemplateProblema(kind, "a".repeat(MENSAGEM_TEMPLATE_MAX + 1))).toMatch(/maior que/);
      expect(mensagemTemplateProblema(kind, "Tudo\u200b bem!")).toMatch(/invisível/);
    });
  });

  describe.each(["respostaNao", "permanenciaMantida", "confirmaBloqueio"] as const)("%s: preâmbulo curto (o sufixo fixo não pode cair no \"Ler mais\")", (kind) => {
    it("teto do preâmbulo é PREAMBULO_MAX (menor que o da coluna)", () => {
      expect(PREAMBULO_MAX).toBeLessThan(MENSAGEM_TEMPLATE_MAX);
      expect(mensagemTemplateMax(kind)).toBe(PREAMBULO_MAX);
      expect(mensagemTemplateProblema(kind, "a".repeat(PREAMBULO_MAX))).toBeNull();
      expect(mensagemTemplateProblema(kind, "a".repeat(PREAMBULO_MAX + 1))).toBe(`Texto maior que ${PREAMBULO_MAX} caracteres`);
    });

    it("até 2 quebras seguidas e 3 no total continuam aceitas", () => {
      expect(mensagemTemplateProblema(kind, "Obrigado!\n\nAté breve.")).toBeNull();
      expect(mensagemTemplateProblema(kind, "Um.\nDois.\nTrês.\nQuatro.")).toBeNull();
      expect(mensagemTemplateProblema(kind, "Um.\r\nDois.\r\n\r\nTrês.")).toBeNull();
    });

    it("rejeita mais de 2 quebras seguidas (inclusive com espaço entre elas ou \\r\\n)", () => {
      for (const t of ["Obrigado!\n\n\nAté breve.", "Obrigado!\n \n\t\nAté breve.", "Obrigado!\r\n\r\n\r\nAté breve.", "Oi\u2028\u2028\u2028fim"]) {
        expect(mensagemTemplateProblema(kind, t), JSON.stringify(t)).toBe("Texto com mais de 2 quebras de linha seguidas");
      }
    });

    it("rejeita mais de 3 quebras no total", () => {
      expect(mensagemTemplateProblema(kind, "Um.\nDois.\nTrês.\nQuatro.\nCinco.")).toBe("Texto com mais de 3 quebras de linha");
      expect(mensagemTemplateProblema(kind, "a\n".repeat(50) + "fim")).toMatch(/quebras de linha/);
    });
  });

  it("tipos sem sufixo fixo seguem com o teto da coluna e sem limite de quebras", () => {
    for (const kind of ["convocacao", "respostaSimComLink", "respostaSimSemAgenda"] as const) {
      expect(mensagemTemplateMax(kind)).toBe(MENSAGEM_TEMPLATE_MAX);
    }
    expect(mensagemTemplateProblema("respostaSimComLink", "Oi!\n\n\n\n\nAgende: {link}")).toBeNull();
    expect(mensagemTemplateProblema("convocacao", "a".repeat(PREAMBULO_MAX + 1))).toBeNull();
  });

  it("respostaNao NÃO ganha a regra de palavra de comando (o preâmbulo pode repetir SIM/NÃO/PARAR)", () => {
    expect(mensagemTemplateProblema("respostaNao", "Responda SIM ou NÃO, ou PARAR.")).toBeNull();
  });
});
