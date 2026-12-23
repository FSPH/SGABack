import { beforeEach, describe, expect, it } from "vitest";
import type { MensagemRecebida } from "../../../platform/whatsapp/inbound.ts";
import {
  SUFIXO_CONFIRMA_BLOQUEIO_FIXO,
  SUFIXO_PERMANENCIA_MANTIDA_FIXO,
  SUFIXO_RESPOSTA_NAO_FIXO,
  textoResposta,
  type TextosPersonalizados,
  type TipoPersonalizavel,
} from "../domain/convocacaoRespostaTexto.ts";
import { conversaFake as conversa, criarCenarioResposta, fakeHasher as hasher, TEL_DOADOR as TEL } from "../../../test/convocacaoRespostaFakes.ts";
import { ContatoHmacNaoConfiguradoError, type LinkEmitido } from "./convocacaoConversaPorts.ts";
import { createProcessarRespostaDoador, JANELA_PARAR_SEM_CONVERSA_DIAS } from "./convocacaoResposta.ts";

const AGORA = new Date("2026-12-21T12:00:00.000Z");
const LINK: LinkEmitido = { url: "https://site/#/agendar/doacao?empresa=hemose&cv=TOKEN_EM_CLARO", tokenHash: "hash-do-token", expiraEm: new Date("2026-12-28T12:00:00.000Z") };
const VITRINE = "https://site/#/agendar?empresa=hemose";

/** Cenário do fake + o que a porta LinkAgendamento recebeu. */
function criarCenario() {
  const base = criarCenarioResposta();
  return {
    ...base,
    s: Object.assign(base.s, {
      links: [] as number[],
      disponibilidade: [] as Array<number | null>,
      agendaDisponivel: true,
      /** O que `emitir` devolve (null = não deu para montar o link). */
      linkEmitido: LINK as LinkEmitido | null,
      vitrine: VITRINE as string | null,
    }),
  };
}

const msg = (texto: string, over: Partial<MensagemRecebida> = {}): MensagemRecebida => ({
  idMensagem: `id-${texto}`,
  instancia: "inst-1",
  telefone: TEL,
  texto,
  recebidaEm: new Date("2026-12-21T11:59:00.000Z"),
  ...over,
});

let cen: ReturnType<typeof criarCenario>;
let processar: ReturnType<typeof createProcessarRespostaDoador>;
/** Textos personalizados devolvidos pela porta RespostaTemplateReader (ausente = null) e as leituras feitas (tipo, empresa). */
let templates: TextosPersonalizados;
let templatesLidos: Array<[TipoPersonalizavel, number]>;

beforeEach(() => {
  cen = criarCenario();
  templates = {};
  templatesLidos = [];
  processar = createProcessarRespostaDoador({
    uow: cen.uow,
    hasher,
    clock: { now: () => AGORA },
    templates: {
      personalizado: async (id, tipo) => (templatesLidos.push([tipo, id]), templates[tipo] ?? null),
    },
    link: {
      disponibilidade: async (c) => (cen.s.disponibilidade.push(c.agendaId), cen.s.agendaDisponivel),
      emitir: async (c) => (cen.s.links.push(c.id), cen.s.linkEmitido),
      vitrine: async () => cen.s.vitrine,
    },
  });
});

describe("processarRespostaDoador", () => {
  it("SIM com agenda: CONFIRMADA, emite o link e enfileira RESPOSTA_SIM ligada à conversa e à inbox; PROCESSADO", async () => {
    cen.s.conversas.push(conversa());
    expect(await processar(msg("sim"))).toBe("PROCESSADO");
    expect(cen.s.disponibilidade).toEqual([7]);
    expect(cen.s.links).toEqual([10]);
    expect(cen.s.salvos).toEqual([
      { id: 10, conversa: expect.objectContaining({ estado: "CONFIRMADA", permanencia: null }), respondidaEm: AGORA, encerradaEm: AGORA, agora: AGORA },
    ]);
    expect(cen.s.envios).toEqual([
      {
        empresaOperadoraId: 2, convocacaoId: 5, registro: "R1", tipo: "RESPOSTA_SIM", telefone: TEL, telefoneChave: `k:${TEL}`,
        conversaId: 10, origemInboundId: 1n, texto: textoResposta("RESPOSTA_SIM", LINK.url),
      },
    ]);
    // Só o hash + validade vão para a conversa; o token em claro só existe no texto da resposta (apagado no SENT/FAILED).
    expect(cen.s.linksGravados).toEqual([{ id: 10, empresaOperadoraId: 2, tokenHash: "hash-do-token", expiraEm: LINK.expiraEm }]);
    expect(cen.s.envios[0].texto).toContain(LINK.url);
    expect([...cen.s.inbox.values()].map((i) => i.resultado)).toEqual(["PROCESSADO"]);
    expect(cen.s.buscas).toEqual([[`k:${TEL}`, `old:${TEL}`]]);
  });

  it("SIM sem agenda disponível: RESPOSTA_SIM_SEM_AGENDA e nenhum link", async () => {
    cen.s.agendaDisponivel = false;
    cen.s.conversas.push(conversa());
    expect(await processar(msg("sim"))).toBe("PROCESSADO");
    expect(cen.s.links).toEqual([]);
    expect(cen.s.linksGravados).toEqual([]);
    expect(cen.s.envios.map((e) => e.tipo)).toEqual(["RESPOSTA_SIM_SEM_AGENDA"]);
    // aponta para a vitrine geral de agendas da empresa
    expect(cen.s.envios[0].texto).toBe(textoResposta("RESPOSTA_SIM_SEM_AGENDA", VITRINE));
  });

  it("SIM com agenda disponível, mas o link não sai (agenda sumiu no meio): CONFIRMADA com RESPOSTA_SIM_SEM_AGENDA (vitrine), nada gravado", async () => {
    cen.s.linkEmitido = null;
    cen.s.conversas.push(conversa());
    expect(await processar(msg("sim"))).toBe("PROCESSADO");
    expect(cen.s.links).toEqual([10]);
    expect(cen.s.linksGravados).toEqual([]);
    expect(cen.s.salvos[0].conversa.estado).toBe("CONFIRMADA");
    expect(cen.s.envios.map((e) => [e.tipo, e.texto])).toEqual([["RESPOSTA_SIM_SEM_AGENDA", textoResposta("RESPOSTA_SIM_SEM_AGENDA", VITRINE)]]);
  });

  it("SIM sem agenda e sem links públicos configurados (vitrine null): texto padrão, sem URL", async () => {
    cen.s.agendaDisponivel = false;
    cen.s.vitrine = null;
    cen.s.conversas.push(conversa());
    await processar(msg("sim"));
    expect(cen.s.envios[0].texto).toBe(textoResposta("RESPOSTA_SIM_SEM_AGENDA"));
  });

  it("NAO: RECUSADA/PENDENTE (continua aberta: encerradaEm null), pergunta de permanência; agenda não é consultada", async () => {
    cen.s.conversas.push(conversa());
    expect(await processar(msg("não"))).toBe("PROCESSADO");
    expect(cen.s.disponibilidade).toEqual([]);
    expect(cen.s.salvos[0]).toMatchObject({ conversa: { estado: "RECUSADA", permanencia: "PENDENTE" }, respondidaEm: AGORA, encerradaEm: null });
    expect(cen.s.envios.map((e) => e.tipo)).toEqual(["RESPOSTA_NAO"]);
    expect(cen.s.linksRevogados).toEqual([]); // sem bloqueio, nada é revogado
  });

  it("NAO com preâmbulo personalizado da empresa: a RESPOSTA_NAO é o preâmbulo da empresa da conversa + a pergunta fixa (só esse template é lido)", async () => {
    templates.RESPOSTA_NAO = "Sem problema, a gente entende!";
    cen.s.conversas.push(conversa());
    expect(await processar(msg("não"))).toBe("PROCESSADO");
    expect(cen.s.envios.map((e) => [e.tipo, e.texto])).toEqual([["RESPOSTA_NAO", `${templates.RESPOSTA_NAO}\n${SUFIXO_RESPOSTA_NAO_FIXO}`]]);
    expect(templatesLidos).toEqual([["RESPOSTA_NAO", 2]]);
  });

  it("NAO concorrente de duas empresas com preâmbulos diferentes: cada envio leva o preâmbulo da empresa DA SUA conversa + a pergunta fixa (sem vazamento)", async () => {
    const TEL_B = "557988887777";
    const textos = new Map<number, string | null>([
      [2, "Empresa 2: tudo bem!"],
      [3, "Empresa 3: sem problema."],
      [4, null], // empresa sem texto próprio => padrão, nunca o de outra empresa
    ]);
    const lidos: number[] = [];
    // a leitura da empresa 2 resolve DEPOIS da 3: a ordem de chegada não pode trocar os textos
    const atraso = (id: number) => new Promise((r) => setTimeout(r, id === 2 ? 15 : 0));
    const p = createProcessarRespostaDoador({
      uow: cen.uow,
      hasher,
      clock: { now: () => AGORA },
      templates: {
        personalizado: async (id, tipo) =>
          tipo === "RESPOSTA_NAO" ? (lidos.push(id), await atraso(id), textos.get(id) ?? null) : "nunca usado {link}",
      },
      link: { disponibilidade: async () => false, emitir: async () => null, vitrine: async () => null },
    });
    const TEL_C = "557977776666";
    cen.s.conversas.push(
      conversa({ id: 10, empresaOperadoraId: 2 }),
      conversa({ id: 20, empresaOperadoraId: 3, telefoneChave: `k:${TEL_B}` }),
      conversa({ id: 30, empresaOperadoraId: 4, telefoneChave: `k:${TEL_C}` }),
    );
    const r = await Promise.all([
      p(msg("não", { idMensagem: "A", telefone: TEL })),
      p(msg("não", { idMensagem: "B", telefone: TEL_B })),
      p(msg("não", { idMensagem: "C", telefone: TEL_C })),
    ]);
    expect(r).toEqual(["PROCESSADO", "PROCESSADO", "PROCESSADO"]);
    expect([...lidos].sort()).toEqual([2, 3, 4]);
    const porConversa = Object.fromEntries(cen.s.envios.map((e) => [e.conversaId, [e.empresaOperadoraId, e.tipo, e.texto]]));
    expect(porConversa).toEqual({
      10: [2, "RESPOSTA_NAO", `Empresa 2: tudo bem!\n${SUFIXO_RESPOSTA_NAO_FIXO}`],
      20: [3, "RESPOSTA_NAO", `Empresa 3: sem problema.\n${SUFIXO_RESPOSTA_NAO_FIXO}`],
      30: [4, "RESPOSTA_NAO", textoResposta("RESPOSTA_NAO")],
    });
  });

  it("NAO sem texto personalizado: RESPOSTA_NAO com o texto padrão", async () => {
    cen.s.conversas.push(conversa());
    await processar(msg("não"));
    expect(cen.s.envios.map((e) => e.texto)).toEqual([textoResposta("RESPOSTA_NAO")]);
  });

  it("SIM com link usa o template SIM da empresa; respostas fixas (REFORMULE) não leem template nenhum", async () => {
    templates = { RESPOSTA_SIM: "Oba! Agende: {link}", RESPOSTA_NAO: "não deve aparecer SIM NÃO" };
    cen.s.conversas.push(conversa());
    await processar(msg("sim"));
    expect(cen.s.envios.map((e) => e.texto)).toEqual([`Oba! Agende: ${LINK.url}`]);
    expect(templatesLidos).toEqual([["RESPOSTA_SIM", 2]]);
    templatesLidos = [];
    cen.s.conversas.push(conversa({ id: 11 }));
    await processar(msg("talvez", { idMensagem: "id-outro" }));
    expect(templatesLidos).toEqual([]);
  });

  it("NAO na pergunta de permanência: bloqueio RECUSA, cancela pendentes (todas as chaves) e confirma; respondidaEm original mantida", async () => {
    const antes = new Date("2026-12-21T10:00:00.000Z");
    cen.s.conversas.push(conversa({ respondidaEm: antes, conversa: { estado: "RECUSADA", permanencia: "PENDENTE" } }));
    expect(await processar(msg("nao"))).toBe("PROCESSADO");
    expect(cen.s.bloqueios.get(`k:${TEL}`)).toEqual({ versao: 1, motivo: "RECUSA" });
    expect(cen.s.cancelados).toEqual([`k:${TEL}`, `old:${TEL}`]);
    // recusa de permanência também revoga os links de agendamento do telefone (todas as chaves de busca)
    expect(cen.s.linksRevogados).toEqual([`k:${TEL}`, `old:${TEL}`]);
    expect(cen.s.envios.map((e) => e.tipo)).toEqual(["CONFIRMA_BLOQUEIO"]);
    expect(cen.s.salvos[0]).toMatchObject({ conversa: { estado: "BLOQUEADA" }, respondidaEm: antes, encerradaEm: AGORA });
  });

  it("INDEFINIDO na pergunta de permanência: REFORMULE_PERMANENCIA (fixo, sem ler template), uma vez só", async () => {
    templates = { RESPOSTA_NAO: "x", PERMANENCIA_MANTIDA: "y", CONFIRMA_BLOQUEIO: "z" };
    cen.s.conversas.push(conversa({ conversa: { estado: "RECUSADA", permanencia: "PENDENTE" } }));
    expect(await processar(msg("talvez"))).toBe("PROCESSADO");
    expect(await processar(msg("hmm"))).toBe("PROCESSADO");
    expect(cen.s.envios.map((e) => [e.tipo, e.texto])).toEqual([["REFORMULE_PERMANENCIA", textoResposta("REFORMULE_PERMANENCIA")]]);
    expect(templatesLidos).toEqual([]);
  });

  it("SIM sem agenda com texto da empresa: usa o texto (com a vitrine) e lê SÓ o template SIM_SEM_AGENDA", async () => {
    templates = { RESPOSTA_SIM: "nunca {link}", RESPOSTA_SIM_SEM_AGENDA: "Escolha outra agenda: {link}" };
    cen.s.agendaDisponivel = false;
    cen.s.conversas.push(conversa());
    await processar(msg("sim"));
    expect(cen.s.envios.map((e) => [e.tipo, e.texto])).toEqual([["RESPOSTA_SIM_SEM_AGENDA", `Escolha outra agenda: ${VITRINE}`]]);
    expect(templatesLidos).toEqual([["RESPOSTA_SIM_SEM_AGENDA", 2]]);
  });

  it("link não saiu (agenda sumiu no meio): a resposta vira SIM_SEM_AGENDA e usa o template dela, não o do SIM", async () => {
    templates = { RESPOSTA_SIM: "nunca {link}", RESPOSTA_SIM_SEM_AGENDA: "Outra agenda: {link}" };
    cen.s.linkEmitido = null;
    cen.s.conversas.push(conversa());
    await processar(msg("sim"));
    expect(cen.s.envios.map((e) => e.texto)).toEqual([`Outra agenda: ${VITRINE}`]);
    expect(templatesLidos).toEqual([["RESPOSTA_SIM_SEM_AGENDA", 2]]);
  });

  it("SIM sem agenda com {link} no texto da empresa mas sem vitrine: texto fixo, nunca {link} literal", async () => {
    templates = { RESPOSTA_SIM_SEM_AGENDA: "Escolha outra agenda: {link}" };
    cen.s.agendaDisponivel = false;
    cen.s.vitrine = null;
    cen.s.conversas.push(conversa());
    await processar(msg("sim"));
    expect(cen.s.envios[0].texto).toBe(textoResposta("RESPOSTA_SIM_SEM_AGENDA"));
    expect(cen.s.envios[0].texto).not.toContain("{link}");
  });

  it("SIM na pergunta de permanência com preâmbulo da empresa: preâmbulo + instrução fixa do PARAR", async () => {
    templates = { PERMANENCIA_MANTIDA: "Que bom que você fica!" };
    cen.s.conversas.push(conversa({ conversa: { estado: "RECUSADA", permanencia: "PENDENTE" } }));
    await processar(msg("sim"));
    expect(cen.s.envios.map((e) => [e.tipo, e.texto])).toEqual([["PERMANENCIA_MANTIDA", `Que bom que você fica!\n${SUFIXO_PERMANENCIA_MANTIDA_FIXO}`]]);
    expect(templatesLidos).toEqual([["PERMANENCIA_MANTIDA", 2]]);
  });

  it("PARAR com preâmbulo da empresa: CONFIRMA_BLOQUEIO = preâmbulo + aviso fixo do bloqueio (empresa da conversa)", async () => {
    templates = { CONFIRMA_BLOQUEIO: "Entendido." };
    cen.s.conversas.push(conversa());
    await processar(msg("parar"));
    expect(cen.s.envios.map((e) => [e.tipo, e.texto])).toEqual([["CONFIRMA_BLOQUEIO", `Entendido.\n${SUFIXO_CONFIRMA_BLOQUEIO_FIXO}`]]);
    expect(templatesLidos).toEqual([["CONFIRMA_BLOQUEIO", 2]]);
  });

  it("NÃO na pergunta de permanência (bloqueio por RECUSA): CONFIRMA_BLOQUEIO com o MESMO preâmbulo da empresa + aviso fixo", async () => {
    templates = { CONFIRMA_BLOQUEIO: "Entendido." };
    cen.s.conversas.push(conversa({ conversa: { estado: "RECUSADA", permanencia: "PENDENTE" } }));
    expect(await processar(msg("não"))).toBe("PROCESSADO");
    expect(cen.s.envios.map((e) => [e.tipo, e.texto])).toEqual([["CONFIRMA_BLOQUEIO", `Entendido.\n${SUFIXO_CONFIRMA_BLOQUEIO_FIXO}`]]);
    expect(templatesLidos).toEqual([["CONFIRMA_BLOQUEIO", 2]]);
  });

  it("INDEFINIDO na permanência depois de já ter reformulado na convocação: sem resposta (o contador é da conversa)", async () => {
    cen.s.conversas.push(conversa({ conversa: { estado: "RECUSADA", permanencia: "PENDENTE", reformulacoes: 1 } }));
    expect(await processar(msg("talvez"))).toBe("PROCESSADO");
    expect(cen.s.envios).toEqual([]);
  });

  it("INDEFINIDO: REFORMULE uma vez; na segunda, sem resposta", async () => {
    cen.s.conversas.push(conversa());
    expect(await processar(msg("talvez"))).toBe("PROCESSADO");
    expect(await processar(msg("hmm"))).toBe("PROCESSADO");
    expect(cen.s.envios.map((e) => e.tipo)).toEqual(["REFORMULE"]);
    expect(cen.s.salvos.at(-1)!.conversa.reformulacoes).toBe(1);
  });

  it("prazo vencido: expira sem processar o SIM (sem agenda, sem resposta, respondidaEm continua null)", async () => {
    cen.s.conversas.push(conversa({ conversa: { expiraEm: new Date("2026-12-21T11:00:00.000Z") } }));
    expect(await processar(msg("sim"))).toBe("PROCESSADO");
    expect(cen.s.disponibilidade).toEqual([]);
    expect(cen.s.envios).toEqual([]);
    expect(cen.s.salvos[0]).toMatchObject({ conversa: { estado: "EXPIRADA" }, respondidaEm: null, encerradaEm: AGORA });
  });

  it("mensagem repetida (mesmo id) => DUPLICADO sem nenhuma escrita nova", async () => {
    cen.s.conversas.push(conversa({ conversa: { estado: "RECUSADA", permanencia: "PENDENTE" } }));
    expect(await processar(msg("sim"))).toBe("PROCESSADO");
    const envios = cen.s.envios.length;
    expect(await processar(msg("sim"))).toBe("DUPLICADO");
    expect(cen.s.envios.length).toBe(envios);
    expect(cen.s.salvos).toHaveLength(1);
  });

  it("corrida entre reentregas (registrar perde para outra entrega) => DUPLICADO, sem efeitos", async () => {
    cen.s.conversas.push(conversa());
    cen.s.corridaInbox = true;
    expect(await processar(msg("sim"))).toBe("DUPLICADO");
    expect(cen.s.salvos).toEqual([]);
    expect(cen.s.envios).toEqual([]);
    expect(cen.s.links).toEqual([]);
  });

  it("sem conversa aberta e não é PARAR => IGNORADO registrado na inbox, nada mais", async () => {
    expect(await processar(msg("sim"))).toBe("IGNORADO");
    expect([...cen.s.inbox.values()].map((i) => i.resultado)).toEqual(["IGNORADO"]);
    expect(cen.s.envios).toEqual([]);
    expect(await processar(msg("sim"))).toBe("DUPLICADO");
  });

  it("telefone que não normaliza => IGNORADO (nem procura conversa)", async () => {
    expect(await processar(msg("parar", { telefone: "123" }))).toBe("IGNORADO");
    expect(cen.s.buscas).toEqual([]);
    expect(cen.s.bloqueios.size).toBe(0);
  });

  it("PARAR com conversa aberta: BLOQUEADA, bloqueio PARAR, cancela pendentes, revoga os links e confirma", async () => {
    cen.s.conversas.push(conversa());
    expect(await processar(msg("PARAR"))).toBe("PROCESSADO");
    expect(cen.s.bloqueios.get(`k:${TEL}`)).toEqual({ versao: 1, motivo: "PARAR" });
    expect(cen.s.linksRevogados).toEqual([`k:${TEL}`, `old:${TEL}`]);
    expect(cen.s.envios.map((e) => e.tipo)).toEqual(["CONFIRMA_BLOQUEIO"]);
  });

  it(`PARAR sem conversa aberta, com conversa recente (${JANELA_PARAR_SEM_CONVERSA_DIAS} dias): bloqueia e confirma na conversa recente`, async () => {
    cen.s.conversas.push(conversa({ id: 11, conversa: { estado: "CONFIRMADA" }, encerradaEm: new Date("2026-12-20T13:00:00.000Z") }));
    expect(await processar(msg("parar"))).toBe("PROCESSADO");
    expect(cen.s.desdeRecente).toEqual(new Date(AGORA.getTime() - JANELA_PARAR_SEM_CONVERSA_DIAS * 86_400_000));
    expect(cen.s.salvos[0]).toMatchObject({ id: 11, conversa: { estado: "BLOQUEADA" }, encerradaEm: new Date("2026-12-20T13:00:00.000Z") });
    expect(cen.s.envios).toEqual([expect.objectContaining({ tipo: "CONFIRMA_BLOQUEIO", conversaId: 11, empresaOperadoraId: 2 })]);
    // PARAR depois do SIM: o link já emitido na conversa CONFIRMADA é revogado
    expect(cen.s.linksRevogados).toEqual([`k:${TEL}`, `old:${TEL}`]);
  });

  it("PARAR repetido (contato já bloqueado): não confirma de novo", async () => {
    cen.s.conversas.push(conversa({ conversa: { estado: "BLOQUEADA" } }));
    cen.s.bloqueios.set(`k:${TEL}`, { versao: 1, motivo: "PARAR" });
    expect(await processar(msg("parar"))).toBe("PROCESSADO");
    expect(cen.s.envios).toEqual([]);
    expect(cen.s.cancelados).toEqual([`k:${TEL}`, `old:${TEL}`]);
  });

  it("PARAR sem conversa nenhuma nos últimos 90 dias: bloqueia em silêncio (sem envio) e PROCESSADO", async () => {
    cen.s.conversas.push(conversa({ conversa: { estado: "CONFIRMADA" }, createdAt: new Date("2026-01-01T00:00:00.000Z") }));
    expect(await processar(msg("parar"))).toBe("PROCESSADO");
    expect(cen.s.bloqueios.get(`k:${TEL}`)).toEqual({ versao: 1, motivo: "PARAR" });
    expect(cen.s.cancelados).toEqual([`k:${TEL}`, `old:${TEL}`]);
    expect(cen.s.linksRevogados).toEqual([`k:${TEL}`, `old:${TEL}`]);
    expect(cen.s.envios).toEqual([]);
    expect(cen.s.salvos).toEqual([]);
    expect([...cen.s.inbox.values()].map((i) => i.resultado)).toEqual(["PROCESSADO"]);
  });

  it("PARAR sem conversa e com corrida na inbox => DUPLICADO sem bloquear", async () => {
    cen.s.corridaInbox = true;
    expect(await processar(msg("parar"))).toBe("DUPLICADO");
    expect(cen.s.bloqueios.size).toBe(0);
  });

  it("sem a chave HMAC configurada: o erro sobe ANTES de abrir a transação", async () => {
    const p = createProcessarRespostaDoador({
      uow: cen.uow,
      hasher: { configurado: () => false, calcularChave: () => { throw new ContatoHmacNaoConfiguradoError(); }, chavesBusca: () => [] },
      clock: { now: () => AGORA },
      templates: { personalizado: async () => null },
      link: { disponibilidade: async () => false, emitir: async () => null, vitrine: async () => null },
    });
    await expect(p(msg("sim"))).rejects.toBeInstanceOf(ContatoHmacNaoConfiguradoError);
    expect(cen.s.transacoes).toBe(0);
  });

  it("erro no meio (enfileirar falha) => a transação inteira desfaz (inbox inclusive) e o erro sobe", async () => {
    cen.s.conversas.push(conversa());
    const p = createProcessarRespostaDoador({
      uow: {
        transacao: (fn) =>
          cen.uow.transacao((r) => fn({ ...r, envios: { enfileirar: async () => { throw new Error("db fora"); } } })),
      },
      hasher,
      clock: { now: () => AGORA },
      templates: { personalizado: async () => null },
      link: { disponibilidade: async () => true, emitir: async () => null, vitrine: async () => null },
    });
    await expect(p(msg("não"))).rejects.toThrow("db fora");
    expect(cen.s.inbox.size).toBe(0);
  });
});
