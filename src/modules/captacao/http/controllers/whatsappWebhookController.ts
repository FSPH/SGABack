/**
 * POST /api/webhooks/evolution (respostas dos doadores à convocação por WhatsApp). Fino: autentica, parseia (adapter do provedor) e
 * chama o caso de uso. Respostas:
 *  - 200 { received: true, result: PROCESSADO | DUPLICADO | IGNORADO } (o descarte do parser também é 200 IGNORADO: o provedor não deve
 *    reentregar o que nunca vamos processar);
 *  - 401 { code: INVALID_SECRET } sem nenhuma escrita (antes até de ler o corpo; loga só o código fixo "segredo invalido");
 *  - 400 { code: INVALID_BODY } se a leitura do corpo falhar (erro de stream);
 *  - 503 { code: WEBHOOK_NOT_CONFIGURED } sem EVOLUTION_WEBHOOK_SECRET / EVOLUTION_INSTANCE_ID / HEMOVIDA_CONTATO_HMAC_KEY;
 *  - 500 { code: WEBHOOK_FAILED } em erro inesperado (o provedor reentrega; a inbox garante a idempotência).
 * NUNCA loga o corpo nem a querystring (o segredo viaja nela; o texto e o telefone são dado pessoal): só códigos de erro.
 */
import type { Context } from "hono";
import { safeErrorCode } from "../../../../platform/http/logRedact.ts";
import { SegredoInvalidoError, WebhookNaoConfiguradoError, type InboundParser } from "../../../../platform/whatsapp/inbound.ts";
import { ContatoHmacNaoConfiguradoError } from "../../application/convocacaoConversaPorts.ts";
import type { ProcessarRespostaDoador } from "../../application/convocacaoResposta.ts";

export type WhatsappWebhookDeps = {
  parser: InboundParser;
  processar: ProcessarRespostaDoador;
  contatoHmacConfigurado: () => boolean;
};

const naoConfigurado = (c: Context, variaveis: string[]) => {
  console.error(`[whatsappWebhook] não configurado: ${variaveis.join(", ")}`);
  return c.json({ error: "Webhook não configurado", code: "WEBHOOK_NOT_CONFIGURED" }, 503);
};

function lerJson(corpoBruto: string): unknown {
  try {
    return JSON.parse(corpoBruto);
  } catch {
    return undefined; // o parser devolve PAYLOAD_INVALIDO
  }
}

export function createWhatsappWebhookController({ parser, processar, contatoHmacConfigurado }: WhatsappWebhookDeps) {
  return async function receber(c: Context) {
    // Autentica ANTES de ler o corpo: sem o segredo a requisição não consome leitura/parse.
    try {
      parser.autenticar({ query: new URL(c.req.url).searchParams, headers: c.req.raw.headers });
    } catch (e) {
      if (e instanceof SegredoInvalidoError) {
        console.warn("[whatsappWebhook] segredo invalido"); // código fixo para alerta; nunca o valor recebido
        return c.json({ error: "Segredo inválido", code: "INVALID_SECRET" }, 401);
      }
      if (e instanceof WebhookNaoConfiguradoError) return naoConfigurado(c, e.variables);
      throw e;
    }
    if (!contatoHmacConfigurado()) return naoConfigurado(c, ["HEMOVIDA_CONTATO_HMAC_KEY"]);

    let corpoBruto: string;
    try {
      corpoBruto = await c.req.text();
    } catch (e) {
      // erro de stream/leitura: 400 genérico aqui, para a exceção não chegar ao errorHandler (que logaria a URL)
      console.error(`[whatsappWebhook] falha ao ler o corpo: ${safeErrorCode(e)}`);
      return c.json({ error: "Corpo inválido", code: "INVALID_BODY" }, 400);
    }

    const parsed = parser.parse(lerJson(corpoBruto));
    if (!parsed.ok) return c.json({ received: true, result: "IGNORADO" });

    try {
      return c.json({ received: true, result: await processar(parsed.mensagem) });
    } catch (e) {
      if (e instanceof ContatoHmacNaoConfiguradoError) return naoConfigurado(c, ["HEMOVIDA_CONTATO_HMAC_KEY"]);
      console.error(`[whatsappWebhook] falha ao processar a mensagem: ${safeErrorCode(e)}`);
      return c.json({ error: "Falha ao processar a mensagem", code: "WEBHOOK_FAILED" }, 500);
    }
  };
}
