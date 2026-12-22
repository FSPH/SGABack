/**
 * POST /api/webhooks/stripe. Sem authMiddleware (a autenticidade é a assinatura HMAC do Stripe) e FORA do csrfOriginGuard (não é navegador, não há cookie;
 * app.ts não lista /api/webhooks: architecture/app tests garantem). O corpo é lido BRUTO (c.req.text) antes de qualquer parse: o HMAC é sobre os bytes
 * exatos. Assinatura inválida => 400 sem nenhuma escrita. Falha ao processar => 500 genérico, sem detalhes (o Stripe reentrega). Corpo > 256 KB => 413.
 */
import { Hono } from "hono";
import { bodyLimit } from "../../../../platform/http/bodyLimit.ts";
import { createRateLimiter, rateLimitByIp } from "../../../../platform/http/rateLimit.ts";
import type { WebhookService } from "../../application/WebhookService.ts";
import { CobrancaError, WebhookAssinaturaInvalidaError } from "../../domain/errors.ts";

export const WEBHOOK_MAX_BYTES = 256 * 1024;

export function createStripeWebhookRouter(webhook: WebhookService) {
  const router = new Hono();
  // generoso: o Stripe entrega de poucos IPs e reentrega em rajadas; o teto só barra abuso grosseiro
  router.use("*", rateLimitByIp(createRateLimiter({ windowMs: 60_000, max: 600 }), "stripe-webhook"));
  router.use("*", bodyLimit({ maxSize: WEBHOOK_MAX_BYTES, onError: (c) => c.json({ error: "Corpo excede o limite", code: "PAYLOAD_TOO_LARGE" }, 413) }));

  router.post("/", async (c) => {
    const corpoBruto = await c.req.text();
    try {
      return c.json({ received: true, result: await webhook.receber(corpoBruto, c.req.header("stripe-signature")) });
    } catch (e) {
      if (e instanceof WebhookAssinaturaInvalidaError) return c.json({ error: "Assinatura inválida", code: "INVALID_SIGNATURE" }, 400);
      if (e instanceof CobrancaError && e.kind === "unavailable") return c.json({ error: e.message, code: e.code }, 503);
      // já registrado como FAILED pelo serviço; o corpo não carrega detalhes do erro (o Stripe só precisa do 5xx para reentregar)
      return c.json({ error: "Falha ao processar o evento", code: "WEBHOOK_FAILED" }, 500);
    }
  });

  return router;
}
