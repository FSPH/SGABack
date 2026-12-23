import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono, type MiddlewareHandler } from "hono";
import { logger } from "hono/logger";
import type { InboundParser } from "../../../../platform/whatsapp/inbound.ts";

// O router padrão (composição real) é importado pelo módulo: o banco nunca pode ser tocado neste teste.
vi.mock("../../../../platform/db/prisma.ts", () => ({
  db: () => {
    throw new Error("sem banco");
  },
  dbUnscoped: () => {
    throw new Error("sem banco");
  },
}));

const { createWhatsappWebhookRouter, WHATSAPP_WEBHOOK_MAX_BYTES } = await import("./whatsappWebhook.ts");
const { createEvolutionGoInbound } = await import("../../../../platform/whatsapp/evolutionGoInbound.ts");
const { createProcessarRespostaDoador } = await import("../../application/convocacaoResposta.ts");
const { ContatoHmacNaoConfiguradoError } = await import("../../application/convocacaoConversaPorts.ts");
const { SUFIXO_RESPOSTA_NAO_FIXO } = await import("../../domain/convocacaoRespostaTexto.ts");
const { redactedPrint } = await import("../../../../platform/http/logRedact.ts");
const { errorHandler } = await import("../../../../platform/http/errorHandler.ts");
const { conversaFake, criarCenarioResposta, fakeHasher, TEL_DOADOR } = await import("../../../../test/convocacaoRespostaFakes.ts");

const SEGREDO = "segredo-do-webhook-123";
const AGORA = new Date("2026-12-21T12:00:00.000Z");
const TEXTO = "Sim, quero doar amanhã";

let env: NodeJS.ProcessEnv;
let cen: ReturnType<typeof criarCenarioResposta>;
let hmacConfigurado: boolean;
let falhar: Error | null;
let app: Hono;
let logs: ReturnType<typeof vi.spyOn>[];
/** Texto personalizado da resposta ao NÃO por empresa (porta RespostaTemplateReader). */
let respostasNao: Map<number, string>;

function montar(parser: InboundParser = createEvolutionGoInbound({ env, now: () => AGORA }), antes?: MiddlewareHandler) {
  const processarReal = createProcessarRespostaDoador({
    uow: cen.uow,
    hasher: fakeHasher,
    link: { disponibilidade: async () => false, emitir: async () => null, vitrine: async () => null },
    clock: { now: () => AGORA },
    templates: { personalizado: async (id, tipo) => (tipo === "RESPOSTA_NAO" ? (respostasNao.get(id) ?? null) : null) },
  });
  const router = createWhatsappWebhookRouter({
    parser,
    processar: async (m) => {
      if (falhar) throw falhar;
      return processarReal(m);
    },
    contatoHmacConfigurado: () => hmacConfigurado,
  });
  const a = new Hono();
  a.use("*", logger(redactedPrint)); // mesmo logger do app.ts
  if (antes) a.use("*", antes);
  a.route("/api/webhooks/evolution", router);
  a.onError(errorHandler);
  return a;
}

beforeEach(() => {
  env = { EVOLUTION_WEBHOOK_SECRET: SEGREDO, EVOLUTION_INSTANCE_ID: "inst-1" } as NodeJS.ProcessEnv;
  cen = criarCenarioResposta();
  hmacConfigurado = true;
  falhar = null;
  respostasNao = new Map();
  logs = (["log", "error", "warn", "info", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
  app = montar();
});

afterEach(() => vi.restoreAllMocks());

function corpo(id = "MSG-1", texto = TEXTO) {
  return JSON.stringify({
    event: "Message",
    instanceName: "inst-1",
    data: {
      Info: { ID: id, Chat: `${TEL_DOADOR}@s.whatsapp.net`, Sender: `${TEL_DOADOR}:7@s.whatsapp.net`, IsFromMe: false, IsGroup: false, Timestamp: "2026-12-21T11:59:30Z" },
      Message: { conversation: texto },
    },
  });
}

const post = (body: string, { query = `?token=${SEGREDO}`, headers = {} as Record<string, string> } = {}) =>
  app.request(`/api/webhooks/evolution${query}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
const json = async (r: Response) => (await r.json()) as any;
const nadaGravado = () => {
  expect(cen.s.transacoes).toBe(0);
  expect(cen.s.inbox.size).toBe(0);
  expect(cen.s.envios).toEqual([]);
};
const todosOsLogs = () => logs.flatMap((s) => s.mock.calls.flat().map(String)).join("\n");

describe("POST /api/webhooks/evolution", () => {
  it("sem token => 401 INVALID_SECRET e nenhuma escrita", async () => {
    const r = await post(corpo(), { query: "" });
    expect(r.status).toBe(401);
    expect(await json(r)).toEqual({ error: "Segredo inválido", code: "INVALID_SECRET" });
    nadaGravado();
  });

  it("token errado (query ou header) => 401 e nenhuma escrita", async () => {
    expect((await post(corpo(), { query: "?token=errado" })).status).toBe(401);
    expect((await post(corpo(), { query: "", headers: { "X-SGA-Webhook-Secret": "errado" } })).status).toBe(401);
    nadaGravado();
  });

  it("segredo pelo header X-SGA-Webhook-Secret também autentica", async () => {
    const r = await post(corpo(), { query: "", headers: { "X-SGA-Webhook-Secret": SEGREDO } });
    expect(r.status).toBe(200);
  });

  it(`corpo acima de ${WHATSAPP_WEBHOOK_MAX_BYTES / 1024} KB => 413 sem processar`, async () => {
    const r = await post("x".repeat(WHATSAPP_WEBHOOK_MAX_BYTES + 1));
    expect(r.status).toBe(413);
    expect(await json(r)).toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    nadaGravado();
  });

  it("200 PROCESSADO: conversa aberta, resposta enfileirada", async () => {
    cen.s.conversas.push(conversaFake());
    const r = await post(corpo());
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({ received: true, result: "PROCESSADO" });
    expect(cen.s.envios.map((e) => e.tipo)).toEqual(["RESPOSTA_SIM_SEM_AGENDA"]);
  });

  it("200 PROCESSADO: NÃO usa o preâmbulo personalizado da empresa da conversa + a pergunta fixa", async () => {
    const personalizada = "Tudo certo, obrigado por avisar!";
    respostasNao.set(2, personalizada);
    respostasNao.set(99, "Texto de outra empresa");
    cen.s.conversas.push(conversaFake());
    const r = await post(corpo("MSG-NAO", "Não posso agora"));
    expect(await json(r)).toEqual({ received: true, result: "PROCESSADO" });
    expect(cen.s.envios.map((e) => [e.tipo, e.texto])).toEqual([["RESPOSTA_NAO", `${personalizada}\n${SUFIXO_RESPOSTA_NAO_FIXO}`]]);
  });

  it("200 DUPLICADO: a mesma mensagem reentregue não processa de novo", async () => {
    cen.s.conversas.push(conversaFake());
    await post(corpo());
    const r = await post(corpo());
    expect(await json(r)).toEqual({ received: true, result: "DUPLICADO" });
    expect(cen.s.envios).toHaveLength(1);
  });

  it("200 IGNORADO: sem conversa aberta (registrado na inbox) e descarte do parser (sem escrita)", async () => {
    expect(await json(await post(corpo()))).toEqual({ received: true, result: "IGNORADO" });
    expect([...cen.s.inbox.values()].map((i) => i.resultado)).toEqual(["IGNORADO"]);
    const transacoes = cen.s.transacoes;
    expect(await json(await post(JSON.stringify({ event: "Receipt", instanceId: "inst-1", data: {} })))).toEqual({ received: true, result: "IGNORADO" });
    expect(await json(await post("não é json"))).toEqual({ received: true, result: "IGNORADO" });
    expect(cen.s.transacoes).toBe(transacoes);
  });

  it("503 sem EVOLUTION_WEBHOOK_SECRET (mesmo com token) e sem gravar", async () => {
    delete env.EVOLUTION_WEBHOOK_SECRET;
    const r = await post(corpo());
    expect(r.status).toBe(503);
    expect(await json(r)).toEqual({ error: "Webhook não configurado", code: "WEBHOOK_NOT_CONFIGURED" });
    nadaGravado();
  });

  it("503 sem HEMOVIDA_CONTATO_HMAC_KEY (checado logo após autenticar, e também se o caso de uso acusar)", async () => {
    hmacConfigurado = false;
    expect((await post(corpo())).status).toBe(503);
    nadaGravado();
    hmacConfigurado = true;
    falhar = new ContatoHmacNaoConfiguradoError();
    expect((await post(corpo())).status).toBe(503);
  });

  it("503 sem EVOLUTION_INSTANCE_ID", async () => {
    delete env.EVOLUTION_INSTANCE_ID;
    expect((await post(corpo())).status).toBe(503);
  });

  it("erro inesperado => 500 WEBHOOK_FAILED genérico", async () => {
    falhar = Object.assign(new Error(`falhou para ${TEL_DOADOR}: ${TEXTO}`), { code: "P2028" });
    const r = await post(corpo());
    expect(r.status).toBe(500);
    expect(await json(r)).toEqual({ error: "Falha ao processar a mensagem", code: "WEBHOOK_FAILED" });
    expect(todosOsLogs()).toContain("P2028");
  });

  it("NUNCA loga o corpo bruto, a querystring (segredo), o telefone ou o texto, em nenhum desfecho", async () => {
    cen.s.conversas.push(conversaFake());
    await post(corpo("MSG-A"));
    await post(corpo("MSG-A"));
    await post(corpo("MSG-B"), { query: "?token=errado-tambem-secreto" });
    falhar = Object.assign(new Error(`falhou para ${TEL_DOADOR}: ${TEXTO}`), { code: "P2028" });
    await post(corpo("MSG-C"));
    delete env.EVOLUTION_WEBHOOK_SECRET;
    await post(corpo("MSG-D"));
    const logged = todosOsLogs();
    expect(logged).toContain("/api/webhooks/evolution?[redacted]");
    for (const proibido of [SEGREDO, "errado-tambem-secreto", "token=", TEL_DOADOR, TEXTO, "MSG-A", "conversation"]) {
      expect(logged, proibido).not.toContain(proibido);
    }
  });

  it("autentica ANTES de ler o corpo: 401 não lê o corpo e avisa só com o código fixo (sem o valor recebido)", async () => {
    let leituras = 0;
    app = montar(undefined, async (c, next) => {
      const original = c.req.text.bind(c.req);
      c.req.text = () => {
        leituras++;
        return original();
      };
      await next();
    });
    expect((await post(corpo(), { query: "?token=palpite-secreto" })).status).toBe(401);
    expect(leituras).toBe(0);
    const avisos = (console.warn as unknown as ReturnType<typeof vi.spyOn>).mock.calls.flat().map(String);
    expect(avisos).toContain("[whatsappWebhook] segredo invalido");
    expect(todosOsLogs()).not.toContain("palpite-secreto");
    expect((await post(corpo())).status).toBe(200);
    expect(leituras).toBe(1);
  });

  it("falha ao ler o corpo => 400 INVALID_BODY genérico, sem escrita e sem a URL/segredo no log", async () => {
    app = montar(undefined, async (c, next) => {
      c.req.text = () => Promise.reject(new Error(`stream quebrou em /api/webhooks/evolution?token=${SEGREDO}`));
      await next();
    });
    const r = await post(corpo());
    expect(r.status).toBe(400);
    expect(await json(r)).toEqual({ error: "Corpo inválido", code: "INVALID_BODY" });
    nadaGravado();
    const logged = todosOsLogs();
    expect(logged).toContain("[whatsappWebhook] falha ao ler o corpo");
    for (const proibido of [SEGREDO, "token="]) expect(logged, proibido).not.toContain(proibido);
  });

  it("exceção comum que escapa do controller (parser/autenticar) cai no errorHandler: 500 genérico e nenhum log com a URL/segredo", async () => {
    const quebrado = (onde: "autenticar" | "parse"): InboundParser => ({
      autenticar: () => {
        if (onde === "autenticar") throw new Error(`autenticar quebrou ${SEGREDO}`);
      },
      parse: () => {
        throw new Error(`parse quebrou para ${TEL_DOADOR}`);
      },
    });
    for (const onde of ["autenticar", "parse"] as const) {
      app = montar(quebrado(onde));
      const r = await post(corpo());
      expect(r.status).toBe(500);
      expect(await json(r)).toEqual({ success: false, error: "Erro interno do servidor", code: "INTERNAL_ERROR" });
    }
    const logged = todosOsLogs();
    expect(logged).toContain("[API Error] POST /api/webhooks/evolution");
    for (const proibido of [SEGREDO, "token=", TEL_DOADOR, "quebrou"]) expect(logged, proibido).not.toContain(proibido);
  });

  it("rate limit por IP (600/min) responde 429", async () => {
    let ultimo = 0;
    for (let i = 0; i < 601; i++) ultimo = (await post("{}", { query: "" })).status;
    expect(ultimo).toBe(429);
  });
});
