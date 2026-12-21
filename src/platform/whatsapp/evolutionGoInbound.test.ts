/**
 * Fixtures SIMULADAS do webhook da Evolution GO (formato ainda não confirmado com uma entrega real: ver o topo de evolutionGoInbound.ts).
 * Ao configurar o webhook de verdade, troque `mensagem()` por um payload real capturado (anonimizado).
 */
import { describe, expect, it } from "vitest";
import { createEvolutionGoInbound, MAX_IDADE_MENSAGEM_MS, telefoneDoJid } from "./evolutionGoInbound.ts";
import { MOTIVOS_IGNORADO, SegredoInvalidoError, WebhookNaoConfiguradoError, hashMensagem, type MotivoIgnorado } from "./inbound.ts";

const AGORA = new Date("2026-12-21T12:00:00.000Z");
const ENV = { EVOLUTION_WEBHOOK_SECRET: "segredo-atual", EVOLUTION_INSTANCE_ID: "inst-1" } as NodeJS.ProcessEnv;
const parser = createEvolutionGoInbound({ env: ENV, now: () => AGORA });

type Over = { info?: Record<string, unknown>; message?: Record<string, unknown> | null; data?: Record<string, unknown>; top?: Record<string, unknown> };

function mensagem({ info = {}, message, data = {}, top = {} }: Over = {}) {
  return {
    event: "Message",
    instanceId: "inst-1",
    campoNovoDoProvedor: { qualquer: true },
    data: {
      Info: {
        ID: "3EB0ABC123",
        Chat: "557999998888@s.whatsapp.net",
        Sender: "557999998888:12@s.whatsapp.net",
        IsFromMe: false,
        IsGroup: false,
        Timestamp: "2026-12-21T11:59:00.000Z",
        PushName: "Doador",
        ...info,
      },
      Message: message === undefined ? { conversation: "Sim, quero!" } : message,
      IsEdit: false,
      ...data,
    },
    ...top,
  };
}

const motivo = (corpo: unknown) => {
  const r = parser.parse(corpo);
  return "motivo" in r ? r.motivo : "OK";
};

describe("evolutionGoInbound.parse", () => {
  it("mensagem de texto completa => MensagemRecebida (telefone sem device/sufixo, data do payload)", () => {
    expect(parser.parse(mensagem())).toEqual({
      ok: true,
      mensagem: {
        idMensagem: "3EB0ABC123",
        instancia: "inst-1",
        telefone: "557999998888",
        texto: "Sim, quero!",
        recebidaEm: new Date("2026-12-21T11:59:00.000Z"),
      },
    });
  });

  it("texto de extendedTextMessage; Chat @lid cai para o Sender/SenderAlt @s.whatsapp.net", () => {
    const r = parser.parse(
      mensagem({
        info: { Chat: "123456789@lid", Sender: "987@lid", SenderAlt: "5579988887777:3@s.whatsapp.net" },
        message: { extendedTextMessage: { text: "não" } },
      }),
    );
    expect(r).toMatchObject({ ok: true, mensagem: { telefone: "5579988887777", texto: "não" } });
  });

  it("Timestamp inválido ou ausente => agora; epoch em segundos é aceito", () => {
    expect(parser.parse(mensagem({ info: { Timestamp: "ontem" } }))).toMatchObject({ ok: true, mensagem: { recebidaEm: AGORA } });
    expect(parser.parse(mensagem({ info: { Timestamp: undefined } }))).toMatchObject({ ok: true, mensagem: { recebidaEm: AGORA } });
    const epoch = Math.floor(AGORA.getTime() / 1000) - 60;
    expect(parser.parse(mensagem({ info: { Timestamp: epoch } }))).toMatchObject({ ok: true, mensagem: { recebidaEm: new Date(epoch * 1000) } });
  });

  const casos: Array<[MotivoIgnorado, unknown]> = [
    ["EVENTO_NAO_MENSAGEM", mensagem({ top: { event: "Receipt" } })],
    ["INSTANCIA_DIFERENTE", mensagem({ top: { instanceId: "outra" } })],
    ["FROM_ME", mensagem({ info: { IsFromMe: true } })],
    ["GRUPO", mensagem({ info: { Chat: "120363000000@g.us", IsGroup: true } })],
    ["BROADCAST_STATUS", mensagem({ info: { Chat: "status@broadcast" } })],
    ["NEWSLETTER", mensagem({ info: { Chat: "120363111111@newsletter" } })],
    ["SEM_TELEFONE", mensagem({ info: { Chat: "1@lid", Sender: "2@lid", SenderAlt: undefined } })],
    ["NAO_TEXTO", mensagem({ message: { imageMessage: { caption: "sim" } } })],
    ["EDICAO", mensagem({ data: { IsEdit: true } })],
    ["EFEMERA_VIEW_ONCE", mensagem({ data: { IsViewOnce: true } })],
    ["TEXTO_VAZIO", mensagem({ message: { conversation: "   " } })],
    ["SEM_ID", mensagem({ info: { ID: "" } })],
    ["ANTIGA", mensagem({ info: { Timestamp: new Date(AGORA.getTime() - MAX_IDADE_MENSAGEM_MS - 1000).toISOString() } })],
    ["PAYLOAD_INVALIDO", { event: "Message", instanceId: "inst-1", data: { Message: { conversation: "sim" } } }],
  ];

  it("cobre todos os motivos de descarte", () => {
    expect(casos.map(([m]) => m).sort()).toEqual([...MOTIVOS_IGNORADO].sort());
  });

  it.each(casos)("%s", (esperado, corpo) => {
    expect(motivo(corpo)).toBe(esperado);
  });

  it("variações: edição por Info.Edit/protocolMessage, efêmera por wrapper, grupo só pelo sufixo, payload não-objeto", () => {
    expect(motivo(mensagem({ info: { Edit: "1" } }))).toBe("EDICAO");
    expect(motivo(mensagem({ message: { conversation: "sim", protocolMessage: { type: 14 } } }))).toBe("EDICAO");
    expect(motivo(mensagem({ message: { ephemeralMessage: { message: {} } } }))).toBe("EFEMERA_VIEW_ONCE");
    expect(motivo(mensagem({ data: { IsEphemeral: true } }))).toBe("EFEMERA_VIEW_ONCE");
    expect(motivo(mensagem({ info: { Chat: "120363000000@g.us" } }))).toBe("GRUPO");
    expect(motivo(mensagem({ message: null }))).toBe("NAO_TEXTO");
    expect(motivo(null)).toBe("PAYLOAD_INVALIDO");
    expect(motivo("texto")).toBe("PAYLOAD_INVALIDO");
    expect(motivo({ event: "Message", instanceId: "inst-1", data: { Info: { ID: 123 } } })).toBe("PAYLOAD_INVALIDO");
  });

  it("SEM_TELEFONE para número fora do Brasil ou sem o DDI 55 (não colide com a canonização brasileira)", () => {
    const comTelefone = (jid: string) => motivo(mensagem({ info: { Chat: jid, Sender: jid, SenderAlt: undefined } }));
    expect(comTelefone("79123456789@s.whatsapp.net")).toBe("SEM_TELEFONE"); // 11 dígitos de outro país (ex.: +7): parece DDD 79 + celular
    expect(comTelefone("14155550123@s.whatsapp.net")).toBe("SEM_TELEFONE"); // EUA
    expect(comTelefone("351912345678@s.whatsapp.net")).toBe("SEM_TELEFONE"); // Portugal
    expect(comTelefone("55799999988887@s.whatsapp.net")).toBe("SEM_TELEFONE"); // 55 + 12 dígitos: longo demais
    expect(comTelefone("55799999@s.whatsapp.net")).toBe("SEM_TELEFONE"); // 55 + 6 dígitos: curto demais
    // o primeiro JID de usuário decide: um Chat estrangeiro não cai para um Sender brasileiro
    expect(motivo(mensagem({ info: { Chat: "79123456789@s.whatsapp.net", Sender: "557999998888@s.whatsapp.net" } }))).toBe("SEM_TELEFONE");
    expect(comTelefone("5579999998888@s.whatsapp.net")).toBe("OK"); // celular com nono dígito
    expect(comTelefone("557932110000@s.whatsapp.net")).toBe("OK"); // 8 dígitos locais
  });

  it("nunca lança, mesmo com lixo", () => {
    for (const lixo of [undefined, 1, [], { data: [] }, { event: "Message", data: null }]) expect(() => parser.parse(lixo)).not.toThrow();
  });
});

describe("telefoneDoJid", () => {
  it("remove device/agente e o servidor; rejeita outros servidores e não-dígitos", () => {
    expect(telefoneDoJid("557999998888@s.whatsapp.net")).toBe("557999998888");
    expect(telefoneDoJid("557999998888:12@s.whatsapp.net")).toBe("557999998888");
    expect(telefoneDoJid("557999998888.0:3@s.whatsapp.net")).toBe("557999998888");
    expect(telefoneDoJid("557999998888@lid")).toBeNull();
    expect(telefoneDoJid("abc@s.whatsapp.net")).toBeNull();
    expect(telefoneDoJid(undefined)).toBeNull();
  });
});

describe("evolutionGoInbound.autenticar", () => {
  const req = (query: string, headers: Record<string, string> = {}) => ({ query: new URLSearchParams(query), headers: new Headers(headers) });
  const autenticar = (env: NodeJS.ProcessEnv, r: ReturnType<typeof req>) => createEvolutionGoInbound({ env }).autenticar(r);

  it("aceita o segredo atual pela querystring ou pelo header", () => {
    expect(() => autenticar(ENV, req("token=segredo-atual"))).not.toThrow();
    expect(() => autenticar(ENV, req("", { "X-SGA-Webhook-Secret": "segredo-atual" }))).not.toThrow();
  });

  it("rotação: aceita também o segredo anterior", () => {
    const env = { ...ENV, EVOLUTION_WEBHOOK_SECRET_ANTERIOR: "segredo-velho" };
    expect(() => autenticar(env, req("token=segredo-velho"))).not.toThrow();
    expect(() => autenticar(env, req("token=segredo-atual"))).not.toThrow();
    expect(() => autenticar(ENV, req("token=segredo-velho"))).toThrow(SegredoInvalidoError);
  });

  it("sem segredo, vazio ou errado => SegredoInvalidoError", () => {
    for (const r of [req(""), req("token="), req("token=errado"), req("", { "X-SGA-Webhook-Secret": "segredo-atua" })]) {
      expect(() => autenticar(ENV, r)).toThrow(SegredoInvalidoError);
    }
  });

  it("sem EVOLUTION_WEBHOOK_SECRET ou sem EVOLUTION_INSTANCE_ID configurados => WebhookNaoConfiguradoError (só o nome da variável)", () => {
    expect(() => autenticar({ EVOLUTION_INSTANCE_ID: "inst-1" } as NodeJS.ProcessEnv, req("token=x"))).toThrow(WebhookNaoConfiguradoError);
    expect(() => autenticar({ EVOLUTION_WEBHOOK_SECRET: "segredo-atual" } as NodeJS.ProcessEnv, req("token=segredo-atual"))).toThrow(
      /EVOLUTION_INSTANCE_ID/,
    );
  });
});

describe("hashMensagem", () => {
  it("sha256 hex de instancia:idMensagem, estável e distinto por instância", () => {
    const a = hashMensagem({ instancia: "inst-1", idMensagem: "X" });
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(hashMensagem({ instancia: "inst-1", idMensagem: "X" })).toBe(a);
    expect(hashMensagem({ instancia: "inst-2", idMensagem: "X" })).not.toBe(a);
  });
});
