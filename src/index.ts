/**
 * SGA - Servidor de Produção/Desenvolvimento (Node.js)
 *
 * Este arquivo é o ponto de entrada para o backend rodando em Node.js.
 * Ele sobe o servidor HTTP (app Hono montado em ./app.ts) e o servidor WebSocket.
 */

import "dotenv/config";
import { serve } from "@hono/node-server";

// Libs
import { createApp } from "./app.ts";
import { createWebSocketServer } from "./modules/chamada/infra/realtime/websocket.ts";
import { RoomOccupancySweeper } from "./modules/chamada/infra/jobs/RoomOccupancySweeper.ts";
import { startEmailWorker } from "./modules/captacao/infra/emailWorker.ts";
import { startRetentionJob } from "./modules/captacao/infra/captacaoRetention.ts";
import { warnCaptacaoBootConfig } from "./modules/captacao/application/captacaoConfig.ts";
import { checkConsentIntegrityAtBoot } from "./modules/captacao/application/captacaoReadiness.ts";
import { assertProxyConfig } from "./platform/http/rateLimit.ts";

// IP do cliente atrás de proxy (rate limit / teto por rede da Captação): em produção sem TRUST_PROXY_HOPS
// o processo NÃO sobe (lança ProxyConfigError), a menos que CAPTACAO_ALLOW_NO_PROXY=true.
assertProxyConfig();
// Links dos e-mails da Captação (CAPTACAO_PUBLIC_BASE_URL/CONFIRM_URL): só avisa (o POST público responde 503).
warnCaptacaoBootConfig();
// Tabelas/triggers do consentimento global (db push nao cria triggers): so loga CRITICAL em producao, nao derruba.
void checkConsentIntegrityAtBoot();

const app = createApp();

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

// Captação: envio do outbox de e-mail (sem SMTP_HOST fica desligado) e retenção/LGPD diária
const emailWorker = startEmailWorker();
const retentionJob = startRetentionJob();

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[SGA Server] ${signal} recebido: encerrando...`);
  // Para de aceitar conexões e espera os envios/limpezas em andamento (máx. 10 s).
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  server.close();
  await Promise.allSettled([emailWorker.stop(), retentionJob.stop()]);
  process.exit(0);
}
process.once("SIGTERM", () => void shutdown("SIGTERM"));
process.once("SIGINT", () => void shutdown("SIGINT"));

console.log(`📡 [Database] Conectando ao PostgreSQL...`);
// [restart trigger] customer_name support active

export default app;
