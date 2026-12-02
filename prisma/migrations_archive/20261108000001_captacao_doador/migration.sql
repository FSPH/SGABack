-- Captação: cadastro de doador reutilizável (opt-in) + código de recuperação por e-mail.
-- ADITIVA e idempotente (CREATE ... IF NOT EXISTS, ADD COLUMN IF NOT EXISTS; CHECKs recriadas com DROP ... IF EXISTS).
-- Não edita migrations anteriores nem apaga dados. APLICAR ANTES do código novo (o código lê/grava estas
-- tabelas/colunas e grava as novas ações de auditoria e o kind DONOR_RECOVERY_CODE do outbox).
--   captacao_doadores: chave = par CPF + e-mail (lookup_key = HMAC com CAPTACAO_PEPPER); cpf/telefone/nascimento
--     cifrados (AES-256-GCM, CAPTACAO_DONOR_KEY). Sem prazo de retenção: apagado a pedido do titular/admin.
--   captacao_doador_codigos: código de 6 dígitos (só o HMAC), validade 10 min, uso único, máx. 5 tentativas.
--   captacao_agendamentos.save_profile / profile_consent_sha256: levam a intenção até a confirmação.
-- Reversão (manual, se preciso), NESTA ordem, senão a CHECK anterior falha com linhas que ela não aceita:
--   1) DELETE FROM captacao_email_outbox WHERE kind = 'DONOR_RECOVERY_CODE';
--      DELETE FROM captacao_audit_log WHERE action IN ('DONOR_PROFILE_SAVE','DONOR_PROFILE_PREFILL','DONOR_PROFILE_ERASE');
--   2) recolocar as CHECKs anteriores (outbox: sem DONOR_RECOVERY_CODE; auditoria: sem DONOR_PROFILE_*);
--   3) DROP das 2 tabelas e das 2 colunas.

CREATE TABLE IF NOT EXISTS "captacao_doadores" (
    "id" SERIAL NOT NULL,
    "lookup_key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "cpf_enc" TEXT NOT NULL,
    "phone_enc" TEXT,
    "birth_date_enc" TEXT,
    "profile_consent_at" TIMESTAMPTZ(3) NOT NULL,
    "profile_consent_sha256" TEXT NOT NULL,
    "last_used_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_doadores_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "captacao_doadores_lookup_key_key" ON "captacao_doadores"("lookup_key");

CREATE TABLE IF NOT EXISTS "captacao_doador_codigos" (
    "id" SERIAL NOT NULL,
    "donor_id" INTEGER NOT NULL,
    "code_hash" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "used_at" TIMESTAMPTZ(3),
    "ip_hash" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_doador_codigos_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "captacao_doador_codigos_donor_id_purpose_idx" ON "captacao_doador_codigos"("donor_id", "purpose");
CREATE INDEX IF NOT EXISTS "captacao_doador_codigos_expires_at_idx" ON "captacao_doador_codigos"("expires_at");

DO $$ BEGIN
    ALTER TABLE "captacao_doador_codigos" ADD CONSTRAINT "captacao_doador_codigos_donor_id_fkey"
        FOREIGN KEY ("donor_id") REFERENCES "captacao_doadores"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "captacao_doador_codigos" DROP CONSTRAINT IF EXISTS "captacao_doador_codigos_check";
ALTER TABLE "captacao_doador_codigos" ADD CONSTRAINT "captacao_doador_codigos_check"
    CHECK ("purpose" IN ('PREFILL', 'ERASE') AND "attempts" >= 0);

ALTER TABLE "captacao_agendamentos" ADD COLUMN IF NOT EXISTS "save_profile" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "captacao_agendamentos" ADD COLUMN IF NOT EXISTS "profile_consent_sha256" TEXT;

-- Outbox: novo kind DONOR_RECOVERY_CODE (e-mail sem agendamento: agendamento_id já é NULL-able).
ALTER TABLE "captacao_email_outbox" DROP CONSTRAINT IF EXISTS "captacao_email_outbox_kind_status_check";
ALTER TABLE "captacao_email_outbox" ADD CONSTRAINT "captacao_email_outbox_kind_status_check"
    CHECK ("kind" IN ('CONFIRMATION_REQUEST', 'CONFIRMATION', 'CANCELLATION', 'DUPLICATE_ATTEMPT', 'DONOR_RECOVERY_CODE')
       AND "status" IN ('PENDING', 'SENDING', 'SENT', 'FAILED', 'SKIPPED')
       AND "attempts" >= 0);

-- Auditoria: mesmo conjunto de services/captacaoAudit.ts (AUDIT_ACTIONS), mais DONOR_PROFILE_*.
ALTER TABLE "captacao_audit_log" DROP CONSTRAINT IF EXISTS "captacao_audit_log_action_check";
ALTER TABLE "captacao_audit_log" ADD CONSTRAINT "captacao_audit_log_action_check"
    CHECK ("action" IN ('LIST_APPOINTMENTS', 'VIEW_APPOINTMENT', 'CANCEL_APPOINTMENT', 'BULK_CANCEL_BY_IP',
                        'SET_ATTENDANCE', 'RESEND_EMAIL', 'ANONYMIZE_APPOINTMENT', 'PERSON_SEARCH', 'SELF_ERASE',
                        'UPDATE_GLOBAL_CONSENT', 'UPDATE_DELIVERY_POLICY',
                        'DONOR_PROFILE_SAVE', 'DONOR_PROFILE_PREFILL', 'DONOR_PROFILE_ERASE'));
