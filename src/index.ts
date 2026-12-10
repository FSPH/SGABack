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
import * as chamada from "./modules/chamada/index.ts";
import * as captacao from "./modules/captacao/index.ts";
import * as identidade from "./modules/identidade/index.ts";
import * as cobranca from "./modules/cobranca/index.ts";
import { assertProxyConfig } from "./platform/http/rateLimit.ts";

// IP do cliente atrás de proxy (rate limit / teto por rede da Captação): em produção sem TRUST_PROXY_HOPS
// o processo NÃO sobe (lança ProxyConfigError), a menos que CAPTACAO_ALLOW_NO_PROXY=true.
assertProxyConfig();
// Captação: links dos e-mails (só avisa; o POST público responde 503) e tabelas/triggers do consentimento
// global (só loga CRITICAL em produção, não derruba). A Chamada não tem verificação de boot.
chamada.bootChecks();
captacao.bootChecks();
// Identidade: com AUTH_MODE=local exige AUTH_JWT_SECRET (>= 32 bytes; sem ele o processo não sobe) e sincroniza o catálogo de permissões.
await identidade.bootChecks();
// Cobrança: valida COBRANCA_ENABLED, BILLING_TIMEZONE e STRIPE_*/BILLING_PUBLIC_BASE_URL (aborta o boot se ligada sem chaves ou com sk_live_ fora de produção).
cobranca.bootChecks();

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

// Chamada: WebSocket no mesmo servidor HTTP + liberação de salas de operadores que saíram sem avisar (sem heartbeat)
chamada.startJobs(server as any);

// Captação: envio do outbox de e-mail (sem SMTP_HOST fica desligado) e retenção/LGPD diária
const captacaoJobs = captacao.startJobs();

// Cobrança: avaliação diária, reconciliação periódica e limpeza de eventos LGPD (só com COBRANCA_ENABLED=true)
const cobrancaEnabled = (process.env.COBRANCA_ENABLED ?? "").trim().toLowerCase() === "true";
const cobrancaJobs = cobrancaEnabled ? cobranca.startJobs() : [];

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[SGA Server] ${signal} recebido: encerrando...`);
  // Para de aceitar conexões e espera os envios/limpezas em andamento (máx. 10 s).
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  server.close();
  await Promise.allSettled([...captacaoJobs, ...cobrancaJobs].map((job) => job.stop()));
  process.exit(0);
}
process.once("SIGTERM", () => void shutdown("SIGTERM"));
process.once("SIGINT", () => void shutdown("SIGINT"));

console.log(`📡 [Database] Conectando ao PostgreSQL...`);
// [restart trigger] customer_name support active

export default app;
