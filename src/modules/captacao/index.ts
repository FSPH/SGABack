/**
 * Módulo Captação (agendamento de doadores): o que a composição (app.ts / index.ts) usa.
 * Só src/app.ts e src/index.ts importam este arquivo (ver architecture.test.ts).
 */
import { checkConsentIntegrityAtBoot } from "./application/captacaoReadiness.ts";
import { estoqueAlertaConfig, warnCaptacaoBootConfig } from "./application/captacaoConfig.ts";
import { createVerificarEstoque } from "./application/estoqueAlerta.ts";
import { startRetentionJob } from "./infra/captacaoRetention.ts";
import { startEmailWorker } from "./infra/emailWorker.ts";
import { startNotificacaoInternaWorker } from "./infra/notificacaoInternaWorker.ts";
import { EmailEstoqueNotifier } from "./infra/estoqueAlertaEmail.ts";
import { isMailerEnabled } from "../../platform/mail/mailer.ts";
import { createAlertaEstadoMemoria } from "./infra/alertaEstadoMemoria.ts";
import { WebhookEstoqueNotifier } from "./infra/estoqueAlertaWebhook.ts";
import { startEstoqueAlertaJob } from "./infra/estoqueAlertaJob.ts";
import { queryEstoque } from "./infra/mysql/estoqueQuery.ts";
import captacaoAdmin from "./http/routes/captacaoAdmin.ts";
import captacaoPublic from "./http/routes/captacaoPublic.ts";
import { registerPermissions } from "../../platform/auth/permissionRegistry.ts";
import { CAPTACAO_PERMISSION_DEFS } from "./domain/permissions.ts";

/** Catálogo de permissões do módulo (a platform só enxerga o registro). */
registerPermissions("captacao", CAPTACAO_PERMISSION_DEFS);

/** Routers Hono; o prefixo e a ORDEM de montagem ficam em app.ts (admin ANTES de /api/admin). */
export const routers = { admin: captacaoAdmin, public: captacaoPublic };

/**
 * Boot: links dos e-mails (CAPTACAO_PUBLIC_BASE_URL/CONFIRM_URL) só avisam (o POST público responde 503);
 * integridade do banco (triggers do consentimento, índices parciais, CHECKs NOT VALID) só loga CRITICAL em produção,
 * não derruba.
 */
export function bootChecks(): void {
  warnCaptacaoBootConfig();
  void checkConsentIntegrityAtBoot();
}

export type JobHandle = { stop(): Promise<void> };

/** Alerta de estoque sanguíneo crítico (global, empresa padrão): composição das portas com os adapters concretos. */
function startEstoqueAlerta(): JobHandle {
  const cfg = estoqueAlertaConfig();
  // Destinos: webhook (env) e e-mail interno (configuração por empresa no banco; só enfileira onde estiver habilitado).
  // O e-mail só entra se o SMTP do sistema existir; sem webhook nem SMTP o job fica desligado.
  const notifiers = [
    ...(cfg.webhookUrl ? [new WebhookEstoqueNotifier({ url: cfg.webhookUrl, secret: cfg.webhookSecret })] : []),
    ...(isMailerEnabled() ? [new EmailEstoqueNotifier()] : []),
  ];
  const verificar = createVerificarEstoque({
    reader: { ler: () => queryEstoque(true) },
    store: createAlertaEstadoMemoria(),
    notifiers,
    clock: { now: () => new Date() },
    nivelMinimo: cfg.nivel,
    repetirMs: cfg.repetirMs,
  });
  return startEstoqueAlertaJob({ configurado: notifiers.length > 0, verificar }, cfg.intervalMs);
}

/**
 * Envio do outbox de e-mail e dos avisos internos (sem SMTP_HOST ficam desligados), retenção/LGPD diária e alerta de estoque
 * crítico (desligado sem ESTOQUE_ALERTA_WEBHOOK_URL e sem SMTP). O shutdown aguarda todos.
 */
export function startJobs(): JobHandle[] {
  const emailWorker = startEmailWorker();
  const notificacaoWorker = startNotificacaoInternaWorker();
  const retentionJob = startRetentionJob();
  const estoqueAlertaJob = startEstoqueAlerta();
  return [emailWorker, notificacaoWorker, retentionJob, estoqueAlertaJob];
}
