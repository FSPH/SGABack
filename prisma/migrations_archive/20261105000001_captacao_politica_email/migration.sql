-- Captação: política de e-mail do doador por agenda (donor_email_mode + confirmation_mode).
-- ADITIVA e idempotente (ADD COLUMN IF NOT EXISTS; CHECKs recriadas com DROP ... IF EXISTS). Não edita migrations
-- anteriores. As linhas existentes recebem o DEFAULT (REQUIRED + EMAIL_CONFIRM) = comportamento atual: nenhuma
-- agenda muda de comportamento. APLICAR ANTES do código novo (o código lê/grava as colunas).
--   donor_email_mode: REQUIRED | OPTIONAL | OFF (e-mail do doador obrigatório, opcional ou nem pedido)
--   confirmation_mode: EMAIL_CONFIRM (double opt-in) | NOTIFY_ONLY (nasce AGENDADO; e-mail só avisa)
-- Combinação: EMAIL_CONFIRM exige donor_email_mode = REQUIRED (o que também barra OFF + EMAIL_CONFIRM).
-- Reversão (manual, se preciso): DROP das 3 CHECKs abaixo e, só então, DROP COLUMN das duas colunas.

ALTER TABLE "captacao_agendas" ADD COLUMN IF NOT EXISTS "donor_email_mode" TEXT NOT NULL DEFAULT 'REQUIRED';
ALTER TABLE "captacao_agendas" ADD COLUMN IF NOT EXISTS "confirmation_mode" TEXT NOT NULL DEFAULT 'EMAIL_CONFIRM';

ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_donor_email_mode_check";
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_donor_email_mode_check"
    CHECK ("donor_email_mode" IN ('REQUIRED', 'OPTIONAL', 'OFF'));

ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_confirmation_mode_check";
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_confirmation_mode_check"
    CHECK ("confirmation_mode" IN ('EMAIL_CONFIRM', 'NOTIFY_ONLY'));

ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_delivery_policy_check";
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_delivery_policy_check"
    CHECK ("confirmation_mode" <> 'EMAIL_CONFIRM' OR "donor_email_mode" = 'REQUIRED');

-- Auditoria da mudança de política (ação sem texto; "details" guarda só modos e contagem). Mesmo conjunto de
-- services/captacaoAudit.ts (AUDIT_ACTIONS), mais UPDATE_DELIVERY_POLICY.
ALTER TABLE "captacao_audit_log" DROP CONSTRAINT IF EXISTS "captacao_audit_log_action_check";
ALTER TABLE "captacao_audit_log" ADD CONSTRAINT "captacao_audit_log_action_check"
    CHECK ("action" IN ('LIST_APPOINTMENTS', 'VIEW_APPOINTMENT', 'CANCEL_APPOINTMENT', 'BULK_CANCEL_BY_IP',
                        'SET_ATTENDANCE', 'RESEND_EMAIL', 'ANONYMIZE_APPOINTMENT', 'PERSON_SEARCH', 'SELF_ERASE',
                        'UPDATE_GLOBAL_CONSENT', 'UPDATE_DELIVERY_POLICY'));
