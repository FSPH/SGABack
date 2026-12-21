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
import { startNotificacaoWhatsappWorker } from "./infra/notificacaoWhatsappWorker.ts";
import { WhatsappEstoqueNotifier } from "./infra/estoqueAlertaWhatsapp.ts";
import { EmailEstoqueNotifier } from "./infra/estoqueAlertaEmail.ts";
import { isMailerEnabled } from "../../platform/mail/mailer.ts";
import { createAlertaEstadoMemoria } from "./infra/alertaEstadoMemoria.ts";
import { WebhookEstoqueNotifier } from "./infra/estoqueAlertaWebhook.ts";
import { startEstoqueAlertaJob } from "./infra/estoqueAlertaJob.ts";
import { queryEstoque } from "./infra/hemovida/estoqueQuery.ts";
import { ConvocacaoEstoqueNotifier } from "./infra/hemovida/estoqueAlertaConvocacao.ts";
import { CaptacaoConvocacaoAutomaticaModel } from "./infra/CaptacaoConvocacaoAutomatica.ts";
import { convocarReal } from "./infra/hemovida/convocacaoReal.ts";
import { startConvocacaoWorker } from "./infra/hemovida/convocacaoWorker.ts";
import { startDoadoresSyncJob } from "./infra/hemovida/doadoresSyncJob.ts";
import { doadoresSyncJobDeps, syncIntervaloMs } from "./infra/hemovida/hemovidaDoadoresCompose.ts";
import { getWhatsAppTransport, isWhatsAppEnabled } from "../../platform/whatsapp/whatsapp.ts";
import { runWithTenant } from "../../platform/tenant/tenantContext.ts";
import captacaoAdmin from "./http/routes/captacaoAdmin.ts";
import captacaoPublic from "./http/routes/captacaoPublic.ts";
import webhookWhatsapp from "./http/routes/whatsappWebhook.ts";
import { registerPermissions } from "../../platform/auth/permissionRegistry.ts";
import { CAPTACAO_PERMISSION_DEFS } from "./domain/permissions.ts";

/** Catálogo de permissões do módulo (a platform só enxerga o registro). */
registerPermissions("captacao", CAPTACAO_PERMISSION_DEFS);

/**
 * Routers Hono; o prefixo e a ORDEM de montagem ficam em app.ts (admin ANTES de /api/admin; webhookWhatsapp em /api/webhooks/evolution,
 * sem authMiddleware e fora do CSRF).
 */
export const routers = { admin: captacaoAdmin, public: captacaoPublic, webhookWhatsapp };

/**
 * Boot: links dos e-mails (CAPTACAO_PUBLIC_BASE_URL/CONFIRM_URL) e segredos curtos do webhook do WhatsApp só avisam (o POST público responde 503);
 * integridade do banco (triggers do consentimento, índices parciais, CHECKs NOT VALID) só loga CRITICAL em produção,
 * não derruba.
 */
export function bootChecks(): void {
  warnCaptacaoBootConfig();
  void checkConsentIntegrityAtBoot();
}

export type JobHandle = { stop(): Promise<void> };

/**
 * Alerta de estoque sanguíneo crítico da empresa gestora (ESTOQUE_ALERTA_EMPRESA_ID; não itera empresas): composição das portas com
 * os adapters concretos. A leitura roda em runWithTenant(gestora) porque as faixas vêm de db() escopado. Sem a empresa => desligado.
 */
const convocacaoAutoDisponivel = (): boolean => isWhatsAppEnabled() && process.env.HEMOVIDA_DEMO !== "1";

function startEstoqueAlerta(): JobHandle {
  const cfg = estoqueAlertaConfig();
  if (cfg.empresaId <= 0) {
    console.warn("[estoqueAlerta] ESTOQUE_ALERTA_EMPRESA_ID não definida: alerta de estoque desligado");
    return { stop: async () => {} };
  }
  const empresaId = cfg.empresaId;
  // Destinos: webhook (env) e e-mail interno (configuração por empresa no banco; só enfileira onde estiver habilitado).
  // E-mail só entra se o SMTP do sistema existir e WhatsApp só se a Evolution estiver configurada no env; sem nenhum destino o job fica desligado.
  const notifiers = [
    ...(cfg.webhookUrl ? [new WebhookEstoqueNotifier({ url: cfg.webhookUrl, secret: cfg.webhookSecret })] : []),
    ...(isMailerEnabled() ? [new EmailEstoqueNotifier()] : []),
    ...(isWhatsAppEnabled() ? [new WhatsappEstoqueNotifier()] : []),
    // Convocação automática de doadores: precisa de Evolution e fora do modo demo (env); quem LIGA é a empresa, na tela (banco; desligada por padrão).
    ...(convocacaoAutoDisponivel()
      ? [new ConvocacaoEstoqueNotifier({ empresaId, convocar: convocarReal, noTenant: runWithTenant, disponivel: convocacaoAutoDisponivel, ligada: async () => (await CaptacaoConvocacaoAutomaticaModel.get()).enabled })]
      : []),
  ];
  const verificar = createVerificarEstoque({
    reader: { ler: () => runWithTenant(empresaId, () => queryEstoque(empresaId, true)) },
    store: createAlertaEstadoMemoria(),
    notifiers,
    clock: { now: () => new Date() },
    nivelMinimo: cfg.nivel,
    repetirMs: cfg.repetirMs,
  });
  return startEstoqueAlertaJob({ configurado: notifiers.length > 0, verificar }, cfg.intervalMs);
}

/**
 * Envio do outbox de e-mail e dos avisos internos por e-mail (sem SMTP_HOST) e por WhatsApp (sem EVOLUTION_API_URL; ficam desligados), retenção/LGPD diária, alerta de estoque
 * crítico (desligado sem ESTOQUE_ALERTA_WEBHOOK_URL, sem SMTP e sem Evolution), outbox de WhatsApp da convocação de doadores (sem
 * EVOLUTION_API_URL fica desligado) e sync do espelho de doadores do Hemovida (sem HEMOVIDA_DB_SERVER e fora do demo fica desligado).
 * O shutdown aguarda todos.
 */
export function startJobs(): JobHandle[] {
  const emailWorker = startEmailWorker();
  const notificacaoWorker = startNotificacaoInternaWorker();
  const notificacaoWhatsappWorker = startNotificacaoWhatsappWorker();
  const retentionJob = startRetentionJob();
  const estoqueAlertaJob = startEstoqueAlerta();
  const convocacaoWorker = startConvocacaoWorker({ transport: getWhatsAppTransport() });
  const doadoresSyncJob = startDoadoresSyncJob(doadoresSyncJobDeps(), { intervalMs: syncIntervaloMs() });
  return [emailWorker, notificacaoWorker, notificacaoWhatsappWorker, retentionJob, estoqueAlertaJob, convocacaoWorker, doadoresSyncJob];
}
