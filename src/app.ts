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

import tickets from "./modules/chamada/http/routes/tickets.ts";
import services from "./modules/chamada/http/routes/services.ts";
import operator from "./modules/chamada/http/routes/operator.ts";
import display from "./modules/chamada/http/routes/display.ts";
import workflows from "./modules/chamada/http/routes/workflows.ts";
import admin from "./modules/chamada/http/routes/admin.ts";
import dashboard from "./modules/chamada/http/routes/dashboard.ts";
import analytics from "./modules/chamada/http/routes/analytics.ts";
import captacaoAdmin from "./modules/captacao/http/routes/captacaoAdmin.ts";
import captacaoPublic from "./modules/captacao/http/routes/captacaoPublic.ts";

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
  // CSRF por Origin nas rotas autenticadas por cookie (não se aplica a /api/tickets público nem ao totem)
  app.use("/api/admin/*", csrfOriginGuard);
  app.use("/api/operator/*", csrfOriginGuard);
  app.use("/api/analytics/*", csrfOriginGuard);

  // Servir arquivos estáticos (vídeos de painéis)
  app.use("/videos/*", serveStatic({ root: "./" }));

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

  // Registro de Rotas
  app.route("/api/tickets", tickets);
  app.route("/api/services", services);
  app.route("/api/operator", operator);
  app.route("/api/display", display);
  app.route("/api/workflows", workflows);
  // Captação ANTES de /api/admin: a cadeia de auth dela (authMiddleware + requireCaptacao: link
  // /captacao ou /admin) responde primeiro e não herda o requireAdminUnlessPublicRead/allowlist do router admin.
  app.route("/api/admin/captacao", captacaoAdmin);
  app.route("/api/admin", admin);
  app.route("/api/dashboard", dashboard);
  app.route("/api/analytics", analytics);
  // Público, sem authMiddleware
  app.route("/api/public/captacao", captacaoPublic);

  // Global Error Handler
  app.onError(errorHandler);

  // Not Found Handler
  app.notFound((c) => {
    return c.json({ success: false, error: "Route not found" }, 404);
  });

  return app;
}
