/**
 * Composição HTTP do SGA (middlewares globais + rotas), sem efeitos de inicialização (servidor,
 * WebSocket, workers ficam em index.ts). Separado para que a ordem de montagem seja testável.
 */
import { Hono } from "hono";
import { logger } from "hono/logger";
import { serveStatic } from "@hono/node-server/serve-static";

import { csrfOriginGuard } from "./platform/http/originGuard.ts";
import { apiCors } from "./platform/http/publicCors.ts";
import { errorHandler } from "./platform/http/errorHandler.ts";
import { redactedPrint } from "./platform/http/logRedact.ts";

import * as chamada from "./modules/chamada/index.ts";
import * as captacao from "./modules/captacao/index.ts";
import * as identidade from "./modules/identidade/index.ts";
import * as cobranca from "./modules/cobranca/index.ts";

export function createApp() {
  const app = new Hono();

  // Middlewares Globais (o print redige o token do doador nos paths públicos)
  app.use("*", logger(redactedPrint));

  // Desabilita cache globalmente na API
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-cache, no-store, must-revalidate");
    c.header("Pragma", "no-cache");
    c.header("Expires", "0");
    await next();
  });

  // CORS: /api/public/* tem CORS próprio sem credentials (CAPTACAO_PUBLIC_ORIGINS); o resto de /api/*
  // mantém a allowlist CORS_ORIGINS com credentials (ver platform/http/publicCors.ts e platform/http/originGuard.ts)
  app.use("/api/*", apiCors);
  // CSRF por Origin nas rotas autenticadas por cookie. NÃO se aplica a /api/tickets, /api/services e /api/display (públicas: totem,
  // acompanhamento e painel, sem cookie; o POST /api/tickets e a captação pública têm guards próprios) nem a /api/public/*.
  // /api/dashboard e /api/live só têm GET (o guard é no-op), mas ficam cobertos caso ganhem mutação.
  app.use("/api/admin/*", csrfOriginGuard);
  app.use("/api/operator/*", csrfOriginGuard);
  app.use("/api/analytics/*", csrfOriginGuard);
  app.use("/api/auth/*", csrfOriginGuard);
  app.use("/api/platform/*", csrfOriginGuard);
  app.use("/api/workflows/*", csrfOriginGuard);
  app.use("/api/dashboard/*", csrfOriginGuard);
  app.use("/api/live/*", csrfOriginGuard);

  // Servir arquivos estáticos (vídeos de painéis): só /videos/<empresaId>/Painel_<id>/<arquivo> de painel da própria empresa da URL
  app.use("/videos/*", chamada.videosAccess, serveStatic({ root: "./" }));

  // Health Check
  app.get("/health", (c) => c.json({ status: "ok", timestamp: new Date().toISOString() }));

  // Injeção de Env (Simulando comportamento do Cloudflare Worker para compatibilidade).
  // Preserva o env do node-server (incoming/outgoing), usado por getConnInfo no rate limit.
  app.use("*", async (c, next) => {
    // @ts-ignore
    c.env = {
      ...((c.env as object | undefined) ?? {}),
      DATABASE_URL: process.env.DATABASE_URL as string,
    };
    await next();
  });

  // Registro de Rotas (explícito e nesta ORDEM: o Hono casa na ordem de montagem)
  app.route("/api/tickets", chamada.routers.tickets);
  app.route("/api/services", chamada.routers.services);
  app.route("/api/operator", chamada.routers.operator);
  app.route("/api/display", chamada.routers.display);
  app.route("/api/workflows", chamada.routers.workflows);
  // Captação ANTES de /api/admin: a cadeia de auth dela (authMiddleware + guards por permissão da Captação)
  // responde primeiro e não herda os guards por permissão do router admin da Chamada.
  app.route("/api/admin/captacao", captacao.routers.admin);
  // Assinatura da própria empresa (assinatura.ler/gerir; empresaId só do token) ANTES de /api/admin. Coberta pelo csrfOriginGuard de /api/admin/*.
  app.route("/api/admin/assinatura", cobranca.routers.assinatura);
  // Identidade (só respondem com AUTH_MODE=local): auth, plataforma (super-admin) e administração da empresa. Também ANTES de /api/admin.
  app.route("/api/auth", identidade.routers.auth);
  // Cobrança (super-admin: catálogo de módulos, preços e régua; plataforma.cobranca.gerir) ANTES de /api/platform: a cadeia de auth dela responde primeiro.
  app.route("/api/platform/billing", cobranca.routers.platform);
app.route("/api/platform", identidade.routers.platform);
  app.route("/api/admin/usuarios", identidade.routers.adminUsuarios);
  app.route("/api/admin/roles", identidade.routers.adminRoles);
  app.route("/api/admin/permissoes", identidade.routers.adminPermissoes);
  app.route("/api/admin/auditoria", identidade.routers.adminAuditoria);
  app.route("/api/admin", chamada.routers.admin);
  app.route("/api/dashboard", chamada.routers.dashboard);
  app.route("/api/analytics", chamada.routers.analytics);
  app.route("/api/live", chamada.routers.live);
  // Webhook do Stripe: SEM authMiddleware (autentica pela assinatura HMAC) e FORA do csrfOriginGuard (servidor-a-servidor, sem cookie). /api/webhooks NUNCA entra
  // na lista de CSRF acima (architecture.test.ts garante).
  app.route("/api/webhooks/stripe", cobranca.routers.webhookStripe);
  // Webhook da Evolution (respostas dos doadores à convocação por WhatsApp): mesmo desenho do Stripe (sem authMiddleware, fora do CSRF);
  // autentica pelo segredo compartilhado (?token= ou X-SGA-Webhook-Secret). O log redige a querystring desta rota.
  app.route("/api/webhooks/evolution", captacao.routers.webhookWhatsapp);
  // Público, sem authMiddleware (a empresa vem do recurso: /e/:empresa/..., token do agendamento, código curto do convite)
  app.route("/api/public/captacao", captacao.routers.public);

  // Global Error Handler
  app.onError(errorHandler);

  // Not Found Handler
  app.notFound((c) => {
    return c.json({ success: false, error: "Route not found" }, 404);
  });

  return app;
}
