-- Regras do questionário de triagem (Captação) podem GERAR ALERTA em vez de tornar o doador inelegível (DDSGA-32).
--  * captacao_regras_inelegibilidade.action: INELIGIBLE (padrão; comportamento anterior) | ALERT.
--    ALERT não barra o agendamento: o alerta é gravado no agendamento para a equipe ver.
--  * captacao_agendamentos.triage_alerts: lista (JSON) de textos dos alertas disparados no agendamento; NULL = sem alerta.
-- Aditiva, idempotente e transacional. Linhas existentes ficam INELIGIBLE (sem mudança de comportamento).
-- Rollback: ALTER TABLE captacao_agendamentos DROP COLUMN triage_alerts; ALTER TABLE captacao_regras_inelegibilidade DROP COLUMN action
-- (só depois de reverter o código).

BEGIN;
SET LOCAL lock_timeout = '15s';

ALTER TABLE "captacao_regras_inelegibilidade" ADD COLUMN IF NOT EXISTS "action" TEXT NOT NULL DEFAULT 'INELIGIBLE';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'captacao_regras_inelegibilidade_action_check') THEN
    ALTER TABLE "captacao_regras_inelegibilidade"
      ADD CONSTRAINT "captacao_regras_inelegibilidade_action_check" CHECK ("action" IN ('INELIGIBLE', 'ALERT'));
  END IF;
END $$;

ALTER TABLE "captacao_agendamentos" ADD COLUMN IF NOT EXISTS "triage_alerts" JSONB;

COMMIT;
