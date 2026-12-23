import { describe, expect, it } from "vitest";
import { LINK_VALIDADE_DIAS } from "./convocacaoAgenda.ts";
import { TIPOS_RESPOSTA } from "./convocacaoConversa.ts";
import { SUFIXO_RESPOSTA_NAO_FIXO, textoResposta } from "./convocacaoRespostaTexto.ts";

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
    const custom = textoResposta("RESPOSTA_SIM", "https://x/link", { respostaSim: "Oba, agende aqui: {link}" });
    expect(custom).toBe("Oba, agende aqui: https://x/link");
    expect(textoResposta("RESPOSTA_SIM", "https://x/link", { respostaSim: null })).toBe(textoResposta("RESPOSTA_SIM", "https://x/link"));
    expect(textoResposta("RESPOSTA_SIM_SEM_AGENDA", "https://x/link", { respostaSim: "Oba, agende aqui: {link}" })).toBe(
      textoResposta("RESPOSTA_SIM_SEM_AGENDA", "https://x/link"),
    );
  });

  it("RESPOSTA_NAO personalizada: preâmbulo da empresa + quebra de linha + pergunta fixa; null/ausente volta ao padrão", () => {
    const preambulo = "Sem problema, a gente entende!";
    const esperado = `${preambulo}\nVocê quer continuar recebendo nossas convocações? Responda SIM para continuar ou NÃO para parar de receber.`;
    expect(textoResposta("RESPOSTA_NAO", null, { respostaNao: preambulo })).toBe(esperado);
    expect(textoResposta("RESPOSTA_NAO", "https://x", { respostaNao: preambulo })).toBe(esperado);
    expect(textoResposta("RESPOSTA_NAO", null, { respostaNao: null })).toBe(textoResposta("RESPOSTA_NAO"));
    expect(textoResposta("RESPOSTA_NAO", null, {})).toBe(textoResposta("RESPOSTA_NAO"));
    // sem personalização: mesmo formato unificado, com o preâmbulo padrão e a pergunta fixa em linha própria
    expect(textoResposta("RESPOSTA_NAO")).toBe(`Tudo bem, obrigado por responder.\n${SUFIXO_RESPOSTA_NAO_FIXO}`);
    expect(textoResposta("RESPOSTA_NAO", null, { respostaNao: "" })).toBe(textoResposta("RESPOSTA_NAO"));
  });

  it("a pergunta fixa sempre fecha a RESPOSTA_NAO (padrão ou personalizada): o preâmbulo não consegue inverter o sentido de SIM/NÃO", () => {
    expect(textoResposta("RESPOSTA_NAO").split("\n").at(-1)).toBe(SUFIXO_RESPOSTA_NAO_FIXO);
    // preâmbulo malicioso/equivocado (inverte o sentido, formatação do WhatsApp): a última linha continua sendo a pergunta fixa
    for (const preambulo of ["Deseja parar de receber? Responda SIM ou NÃO.", "~Responda SIM para continuar~", "```NÃO = continuar```"]) {
      const texto = textoResposta("RESPOSTA_NAO", null, { respostaNao: preambulo });
      expect(texto.startsWith(preambulo)).toBe(true);
      expect(texto.split("\n").at(-1)).toBe(SUFIXO_RESPOSTA_NAO_FIXO);
    }
  });

  it("textos fixos ficam literalmente iguais com qualquer link/personalizados (regressão da assinatura com TextosPersonalizados)", () => {
    const FIXOS = {
      PERMANENCIA_MANTIDA:
        "Combinado! Você continuará recebendo nossas convocações quando seu tipo sanguíneo for necessário. Se mudar de ideia, responda PARAR para não receber mais.",
      REFORMULE: "Desculpe, não entendi. Responda SIM para doar, NÃO se não puder agora ou PARAR para não receber mais mensagens.",
      CONFIRMA_BLOQUEIO: "Pronto, você não receberá mais mensagens de convocação. Obrigado!",
      RESPOSTA_SIM_SEM_AGENDA:
        "Obrigado por aceitar doar! No momento não há horários disponíveis para agendamento; procure o hemocentro ou aguarde um novo contato.",
      RESPOSTA_NAO:
        "Tudo bem, obrigado por responder.\nVocê quer continuar recebendo nossas convocações? Responda SIM para continuar ou NÃO para parar de receber.",
      RESPOSTA_SIM: "Obrigado por aceitar doar! Procure o hemocentro para agendar o melhor dia e horário para a sua doação.",
    } as const;
    const todos = { respostaSim: "Oba {link} SIM NÃO", respostaNao: "Outro texto SIM NÃO" };
    for (const tipo of ["PERMANENCIA_MANTIDA", "REFORMULE", "CONFIRMA_BLOQUEIO"] as const) {
      expect(textoResposta(tipo), tipo).toBe(FIXOS[tipo]);
      expect(textoResposta(tipo, "https://x/link", todos), tipo).toBe(FIXOS[tipo]);
      expect(textoResposta(tipo, null, todos), tipo).toBe(FIXOS[tipo]);
    }
    expect(textoResposta("RESPOSTA_SIM_SEM_AGENDA", null, todos)).toBe(FIXOS.RESPOSTA_SIM_SEM_AGENDA);
    expect(textoResposta("RESPOSTA_SIM_SEM_AGENDA", "https://v", todos)).toBe(
      "Obrigado por aceitar doar! A agenda desta convocação não está mais disponível, mas você pode escolher outra agenda aqui: https://v",
    );
    // RESPOSTA_SIM sem link não usa o template da empresa (ele exige {link}); padrão do NÃO intacto
    expect(textoResposta("RESPOSTA_SIM", null, todos)).toBe(FIXOS.RESPOSTA_SIM);
    expect(textoResposta("RESPOSTA_NAO", null, { respostaNao: null })).toBe(FIXOS.RESPOSTA_NAO);
    // string vazia vinda do banco/legado nunca vira mensagem em branco
    expect(textoResposta("RESPOSTA_NAO", null, { respostaNao: "" })).toBe(FIXOS.RESPOSTA_NAO);
  });

  it("respostaNao passada para outro tipo é ignorada (e respostaSim não vale para RESPOSTA_NAO)", () => {
    const personalizados = { respostaNao: "Outro texto SIM NÃO" };
    expect(textoResposta("RESPOSTA_SIM", "https://x/link", personalizados)).toBe(textoResposta("RESPOSTA_SIM", "https://x/link"));
    expect(textoResposta("PERMANENCIA_MANTIDA", null, personalizados)).toBe(textoResposta("PERMANENCIA_MANTIDA"));
    expect(textoResposta("REFORMULE", null, personalizados)).toBe(textoResposta("REFORMULE"));
    expect(textoResposta("RESPOSTA_NAO", null, { respostaSim: "Oba {link}" })).toBe(textoResposta("RESPOSTA_NAO"));
  });
});
