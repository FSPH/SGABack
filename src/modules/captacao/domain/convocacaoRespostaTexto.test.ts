import { describe, expect, it } from "vitest";
import { LINK_VALIDADE_DIAS } from "./convocacaoAgenda.ts";
import { TIPOS_RESPOSTA } from "./convocacaoConversa.ts";
import {
  SUFIXO_CONFIRMA_BLOQUEIO_FIXO,
  SUFIXO_PERMANENCIA_MANTIDA_FIXO,
  SUFIXO_RESPOSTA_NAO_FIXO,
  TEMPLATE_RESPOSTA_SIM_COM_LINK,
  TEMPLATE_RESPOSTA_SIM_SEM_AGENDA_COM_LINK,
  ehPersonalizavel,
  modeloResposta,
  textoResposta,
  type TipoPersonalizavel,
} from "./convocacaoRespostaTexto.ts";

const PERSONALIZAVEIS = TIPOS_RESPOSTA.filter(ehPersonalizavel);
const COM_SUFIXO = ["RESPOSTA_NAO", "PERMANENCIA_MANTIDA", "CONFIRMA_BLOQUEIO"] as const satisfies readonly TipoPersonalizavel[];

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

  it("REFORMULE_PERMANENCIA repete a pergunta de permanência e nunca fala em doar", () => {
    const texto = textoResposta("REFORMULE_PERMANENCIA");
    expect(texto).toBe(`Desculpe, não entendi.\n${SUFIXO_RESPOSTA_NAO_FIXO}`);
    expect(texto).not.toMatch(/doa/i);
    expect(textoResposta("REFORMULE")).toMatch(/doar/);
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
    const custom = textoResposta("RESPOSTA_SIM", "https://x/link", { RESPOSTA_SIM: "Oba, agende aqui: {link}" });
    expect(custom).toBe("Oba, agende aqui: https://x/link");
    expect(textoResposta("RESPOSTA_SIM", "https://x/link", { RESPOSTA_SIM: null })).toBe(textoResposta("RESPOSTA_SIM", "https://x/link"));
    expect(textoResposta("RESPOSTA_SIM_SEM_AGENDA", "https://x/link", { RESPOSTA_SIM: "Oba, agende aqui: {link}" })).toBe(
      textoResposta("RESPOSTA_SIM_SEM_AGENDA", "https://x/link"),
    );
  });

  it("RESPOSTA_SIM_SEM_AGENDA personalizada: usa o texto da empresa com a vitrine; {link} é opcional", () => {
    expect(textoResposta("RESPOSTA_SIM_SEM_AGENDA", "https://v", { RESPOSTA_SIM_SEM_AGENDA: "Escolha outra agenda: {link}" })).toBe(
      "Escolha outra agenda: https://v",
    );
    expect(textoResposta("RESPOSTA_SIM_SEM_AGENDA", "https://v", { RESPOSTA_SIM_SEM_AGENDA: "Procure o hemocentro." })).toBe(
      "Procure o hemocentro.",
    );
    expect(textoResposta("RESPOSTA_SIM", "https://x", { RESPOSTA_SIM_SEM_AGENDA: "Outro {link}" })).toBe(textoResposta("RESPOSTA_SIM", "https://x"));
  });

  it("RESPOSTA_SIM_SEM_AGENDA personalizada com {link} e SEM vitrine cai no texto fixo (nunca manda {link} literal)", () => {
    for (const link of [null, undefined, ""]) {
      const texto = textoResposta("RESPOSTA_SIM_SEM_AGENDA", link, { RESPOSTA_SIM_SEM_AGENDA: "Escolha outra agenda: {link}" });
      expect(texto).toBe(textoResposta("RESPOSTA_SIM_SEM_AGENDA"));
      expect(texto).not.toContain("{link}");
    }
  });

  it("RESPOSTA_NAO personalizada: preâmbulo da empresa + quebra de linha + pergunta fixa; null/ausente volta ao padrão", () => {
    const preambulo = "Sem problema, a gente entende!";
    const esperado = `${preambulo}\nVocê quer continuar recebendo nossas convocações? Responda SIM para continuar ou NÃO para parar de receber.`;
    expect(textoResposta("RESPOSTA_NAO", null, { RESPOSTA_NAO: preambulo })).toBe(esperado);
    expect(textoResposta("RESPOSTA_NAO", "https://x", { RESPOSTA_NAO: preambulo })).toBe(esperado);
    expect(textoResposta("RESPOSTA_NAO", null, { RESPOSTA_NAO: null })).toBe(textoResposta("RESPOSTA_NAO"));
    expect(textoResposta("RESPOSTA_NAO", null, {})).toBe(textoResposta("RESPOSTA_NAO"));
    // sem personalização: mesmo formato unificado, com o preâmbulo padrão e a pergunta fixa em linha própria
    expect(textoResposta("RESPOSTA_NAO")).toBe(`Tudo bem, obrigado por responder.\n${SUFIXO_RESPOSTA_NAO_FIXO}`);
    expect(textoResposta("RESPOSTA_NAO", null, { RESPOSTA_NAO: "" })).toBe(textoResposta("RESPOSTA_NAO"));
  });

  it("a pergunta fixa sempre fecha a RESPOSTA_NAO (padrão ou personalizada): o preâmbulo não consegue inverter o sentido de SIM/NÃO", () => {
    expect(textoResposta("RESPOSTA_NAO").split("\n").at(-1)).toBe(SUFIXO_RESPOSTA_NAO_FIXO);
    // preâmbulo malicioso/equivocado (inverte o sentido, formatação do WhatsApp): a última linha continua sendo a pergunta fixa
    for (const preambulo of ["Deseja parar de receber? Responda SIM ou NÃO.", "~Responda SIM para continuar~", "```NÃO = continuar```"]) {
      const texto = textoResposta("RESPOSTA_NAO", null, { RESPOSTA_NAO: preambulo });
      expect(texto.startsWith(preambulo)).toBe(true);
      expect(texto.split("\n").at(-1)).toBe(SUFIXO_RESPOSTA_NAO_FIXO);
    }
  });

  it("PERMANENCIA_MANTIDA e CONFIRMA_BLOQUEIO personalizadas: preâmbulo da empresa + quebra de linha + sufixo fixo", () => {
    expect(textoResposta("PERMANENCIA_MANTIDA", null, { PERMANENCIA_MANTIDA: "Que bom!" })).toBe(`Que bom!\n${SUFIXO_PERMANENCIA_MANTIDA_FIXO}`);
    expect(textoResposta("CONFIRMA_BLOQUEIO", "https://x", { CONFIRMA_BLOQUEIO: "Entendido." })).toBe(`Entendido.\n${SUFIXO_CONFIRMA_BLOQUEIO_FIXO}`);
    for (const tipo of ["PERMANENCIA_MANTIDA", "CONFIRMA_BLOQUEIO"] as const) {
      expect(textoResposta(tipo, null, { [tipo]: "" }), tipo).toBe(textoResposta(tipo));
      expect(textoResposta(tipo, null, { [tipo]: null }), tipo).toBe(textoResposta(tipo));
    }
    expect(SUFIXO_PERMANENCIA_MANTIDA_FIXO).toMatch(/PARAR/);
  });

  it("textos padrão literais (snapshot do que o doador recebe sem personalização)", () => {
    const FIXOS = {
      PERMANENCIA_MANTIDA:
        "Combinado! Você continuará recebendo nossas convocações quando seu tipo sanguíneo for necessário.\nSe mudar de ideia, responda PARAR para não receber mais.",
      REFORMULE: "Desculpe, não entendi. Responda SIM para doar, NÃO se não puder agora ou PARAR para não receber mais mensagens.",
      REFORMULE_PERMANENCIA:
        "Desculpe, não entendi.\nVocê quer continuar recebendo nossas convocações? Responda SIM para continuar ou NÃO para parar de receber.",
      CONFIRMA_BLOQUEIO: "Pronto, obrigado!\nVocê não receberá mais mensagens de convocação.",
      RESPOSTA_SIM_SEM_AGENDA:
        "Obrigado por aceitar doar! No momento não há horários disponíveis para agendamento; procure o hemocentro ou aguarde um novo contato.",
      RESPOSTA_NAO:
        "Tudo bem, obrigado por responder.\nVocê quer continuar recebendo nossas convocações? Responda SIM para continuar ou NÃO para parar de receber.",
      RESPOSTA_SIM: "Obrigado por aceitar doar! Procure o hemocentro para agendar o melhor dia e horário para a sua doação.",
    } as const satisfies Record<(typeof TIPOS_RESPOSTA)[number], string>;
    for (const tipo of TIPOS_RESPOSTA) expect(textoResposta(tipo), tipo).toBe(FIXOS[tipo]);
    expect(textoResposta("RESPOSTA_SIM_SEM_AGENDA", "https://v")).toBe(
      "Obrigado por aceitar doar! A agenda desta convocação não está mais disponível, mas você pode escolher outra agenda aqui: https://v",
    );
  });

  it("os pedidos de reformular são fixos: ignoram link e qualquer personalização", () => {
    const todos = Object.fromEntries(PERSONALIZAVEIS.map((t) => [t, "Outro texto {link} SIM NÃO"]));
    for (const tipo of ["REFORMULE", "REFORMULE_PERMANENCIA"] as const) {
      expect(textoResposta(tipo, "https://x/link", todos), tipo).toBe(textoResposta(tipo));
      expect(textoResposta(tipo, null, todos), tipo).toBe(textoResposta(tipo));
    }
    // RESPOSTA_SIM sem link não usa o template da empresa (ele exige {link})
    expect(textoResposta("RESPOSTA_SIM", null, todos)).toBe(textoResposta("RESPOSTA_SIM"));
  });

  it("personalização de um tipo é ignorada pelos outros", () => {
    for (const dono of PERSONALIZAVEIS) {
      for (const tipo of TIPOS_RESPOSTA.filter((t) => t !== dono)) {
        expect(textoResposta(tipo, "https://x/link", { [dono]: "Texto da empresa" }), `${dono} -> ${tipo}`).toBe(textoResposta(tipo, "https://x/link"));
        expect(textoResposta(tipo, null, { [dono]: "Texto da empresa" }), `${dono} -> ${tipo}`).toBe(textoResposta(tipo));
      }
    }
  });
});

describe("tipos personalizáveis e modelo", () => {
  it("personalizáveis: as duas respostas com link e as três com sufixo; os pedidos de reformular não", () => {
    expect(PERSONALIZAVEIS).toEqual(["RESPOSTA_SIM", "RESPOSTA_SIM_SEM_AGENDA", "RESPOSTA_NAO", "PERMANENCIA_MANTIDA", "CONFIRMA_BLOQUEIO"]);
    expect(ehPersonalizavel("REFORMULE")).toBe(false);
    expect(ehPersonalizavel("REFORMULE_PERMANENCIA")).toBe(false);
  });

  it("consistência: padrao + quebra de linha + sufixoFixo == texto realmente enviado sem personalização", () => {
    for (const tipo of COM_SUFIXO) {
      const { padrao, sufixoFixo } = modeloResposta(tipo);
      expect(sufixoFixo, tipo).not.toBeNull();
      expect(`${padrao}\n${sufixoFixo}`, tipo).toBe(textoResposta(tipo));
      // e o personalizado troca só o padrão
      expect(textoResposta(tipo, null, { [tipo]: "X" }), tipo).toBe(`X\n${sufixoFixo}`);
    }
  });

  it("tipos com link: padrao é o template com {link} do envio real, sem sufixo", () => {
    expect(modeloResposta("RESPOSTA_SIM")).toEqual({ padrao: TEMPLATE_RESPOSTA_SIM_COM_LINK, sufixoFixo: null });
    expect(modeloResposta("RESPOSTA_SIM_SEM_AGENDA")).toEqual({ padrao: TEMPLATE_RESPOSTA_SIM_SEM_AGENDA_COM_LINK, sufixoFixo: null });
    for (const tipo of ["RESPOSTA_SIM", "RESPOSTA_SIM_SEM_AGENDA"] as const) {
      expect(modeloResposta(tipo).padrao.replace("{link}", "https://l"), tipo).toBe(textoResposta(tipo, "https://l"));
    }
  });
});
