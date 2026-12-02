-- Captação: auditoria da alteração do consentimento global (ação UPDATE_GLOBAL_CONSENT).
-- Idempotente (ADD COLUMN IF NOT EXISTS; CHECK recriada com DROP ... IF EXISTS). Não edita migrations anteriores.
-- "details" guarda SÓ metadados da mudança (tipos alterados, versão anterior/nova, sha256 anterior/novo): NUNCA o texto.

ALTER TABLE "captacao_audit_log" ADD COLUMN IF NOT EXISTS "details" JSONB;

-- Mesmo conjunto de services/captacaoAudit.ts (AUDIT_ACTIONS), mais UPDATE_GLOBAL_CONSENT.
ALTER TABLE "captacao_audit_log" DROP CONSTRAINT IF EXISTS "captacao_audit_log_action_check";
ALTER TABLE "captacao_audit_log" ADD CONSTRAINT "captacao_audit_log_action_check"
    CHECK ("action" IN ('LIST_APPOINTMENTS', 'VIEW_APPOINTMENT', 'CANCEL_APPOINTMENT', 'BULK_CANCEL_BY_IP',
                        'SET_ATTENDANCE', 'RESEND_EMAIL', 'ANONYMIZE_APPOINTMENT', 'PERSON_SEARCH', 'SELF_ERASE',
                        'UPDATE_GLOBAL_CONSENT'));
