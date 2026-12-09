/**
 * Módulo Captação (agendamento de doadores): o que a composição (app.ts / index.ts) usa.
 * Só src/app.ts e src/index.ts importam este arquivo (ver architecture.test.ts).
 */
import { checkConsentIntegrityAtBoot } from "./application/captacaoReadiness.ts";
import { warnCaptacaoBootConfig } from "./application/captacaoConfig.ts";
import { startRetentionJob } from "./infra/captacaoRetention.ts";
import { startEmailWorker } from "./infra/emailWorker.ts";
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

/** Envio do outbox de e-mail (sem SMTP_HOST fica desligado) e retenção/LGPD diária. O shutdown aguarda os dois. */
export function startJobs(): JobHandle[] {
  const emailWorker = startEmailWorker();
  const retentionJob = startRetentionJob();
  return [emailWorker, retentionJob];
}
