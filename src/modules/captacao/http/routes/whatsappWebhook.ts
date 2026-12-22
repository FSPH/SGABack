/**
 * Router do webhook de respostas do WhatsApp (Evolution GO), montado em app.ts como /api/webhooks/evolution logo após o do Stripe.
 * Mesmo desenho do webhook do Stripe: sem login (autentica pelo segredo compartilhado, ver platform/whatsapp/inbound.ts), FORA do
 * csrfOriginGuard (servidor-a-servidor, sem cookie), corpo BRUTO, limite de 256 KB (413) e rate limit por IP. O log de requisições
 * redige a querystring desta rota (platform/http/logRedact.ts): o segredo pode vir em `?token=`.
 */
import { Hono } from "hono";
import { bodyLimit } from "../../../../platform/http/bodyLimit.ts";
import { createRateLimiter, rateLimitByIp } from "../../../../platform/http/rateLimit.ts";
import { evolutionGoInbound } from "../../../../platform/whatsapp/evolutionGoInbound.ts";
import { processarRespostaDoadorReal } from "../../infra/hemovida/convocacaoRespostaReal.ts";
import { telefoneChaveHmac } from "../../infra/hemovida/telefoneChaveHmac.ts";
import { createWhatsappWebhookController, type WhatsappWebhookDeps } from "../controllers/whatsappWebhookController.ts";

export const WHATSAPP_WEBHOOK_MAX_BYTES = 256 * 1024;

export function createWhatsappWebhookRouter(deps: WhatsappWebhookDeps) {
  const router = new Hono();
  // generoso: a Evolution entrega de um único IP e em rajadas (muitas respostas logo após uma convocação); o teto só barra abuso
  router.use("*", rateLimitByIp(createRateLimiter({ windowMs: 60_000, max: 600 }), "whatsapp-webhook"));
  router.use(
    "*",
    bodyLimit({ maxSize: WHATSAPP_WEBHOOK_MAX_BYTES, onError: (c) => c.json({ error: "Corpo excede o limite", code: "PAYLOAD_TOO_LARGE" }, 413) }),
  );
  router.post("/", createWhatsappWebhookController(deps));
  return router;
}

export default createWhatsappWebhookRouter({
  parser: evolutionGoInbound,
  processar: processarRespostaDoadorReal,
  contatoHmacConfigurado: () => telefoneChaveHmac.configurado(),
});
