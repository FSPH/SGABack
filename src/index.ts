/**
 * SGA - Servidor de Produção/Desenvolvimento (Node.js)
 * 
 * Este arquivo é o ponto de entrada para o backend rodando em Node.js.
 * Ele configura o servidor HTTP (Hono) e o servidor WebSocket.
 */

import "dotenv/config";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { serveStatic } from "@hono/node-server/serve-static";

// Libs
import { createWebSocketServer } from "./lib/websocket.ts";
import authMiddleware from "./utils/authMiddleware.ts";
import { corsOrigin, csrfOriginGuard } from "./utils/originGuard.ts";
import { errorHandler } from "./utils/errorHandler.ts";
import { RoomOccupancySweeper } from "./services/RoomOccupancySweeper.ts";

// Rotas
import tickets from "./routes/tickets.ts";
import services from "./routes/services.ts";
import operator from "./routes/operator.ts";
import display from "./routes/display.ts";
import workflows from "./routes/workflows.ts";
import admin from "./routes/admin.ts";
import dashboard from "./routes/dashboard.ts";
import analytics from "./routes/analytics.ts";

const app = new Hono();

// Middlewares Globais
app.use("*", logger());

// Desabilita cache globalmente na API
app.use("*", async (c, next) => {
  c.header("Cache-Control", "no-cache, no-store, must-revalidate");
  c.header("Pragma", "no-cache");
  c.header("Expires", "0");
  await next();
});

// CORS: allowlist via CORS_ORIGINS (CSV); sem a env, same-host (ver utils/originGuard.ts)
app.use("/api/*", cors({
  origin: corsOrigin,
  credentials: true,
}));
// CSRF por Origin nas rotas autenticadas por cookie (não se aplica a /api/tickets público nem ao totem)
app.use("/api/admin/*", csrfOriginGuard);
app.use("/api/operator/*", csrfOriginGuard);
app.use("/api/analytics/*", csrfOriginGuard);
// app.use("/api/*", authMiddleware);

// Servir arquivos estáticos (vídeos de painéis)
app.use("/videos/*", serveStatic({ root: "./" }));

// Health Check
app.get("/health", (c) => c.json({ status: "ok", timestamp: new Date().toISOString() }));

// Injeção de Env (Simulando comportamento do Cloudflare Worker para compatibilidade)
app.use("*", async (c, next) => {
  // @ts-ignore
  c.env = {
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
app.route("/api/admin", admin);
app.route("/api/dashboard", dashboard);
app.route("/api/analytics", analytics);

// Global Error Handler
app.onError(errorHandler);

// Not Found Handler
app.notFound((c) => {
  return c.json({ success: false, error: "Route not found" }, 404);
});

// Inicialização do Servidor
const PORT = Number(process.env.SERVER_PORT ?? 3001);

const server = serve({ 
  fetch: app.fetch, 
  port: PORT, 
  hostname: "0.0.0.0",
  overrideGlobalObjects: false 
}, (info) => {
  console.log(`🚀 [SGA Server] Rodando em http://0.0.0.0:${info.port}`);
});

// Inicia WebSocket no mesmo servidor HTTP
createWebSocketServer(server as any);

// Libera salas de operadores que saíram sem avisar (sem heartbeat) e notifica os frontends
RoomOccupancySweeper.start();

console.log(`📡 [Database] Conectando ao PostgreSQL...`);
// [restart trigger] customer_name support active

export default app;
