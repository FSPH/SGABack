-- Captação: correções das revisões de segurança e LGPD.
-- Idempotente (IF NOT EXISTS / DO-EXCEPTION / DROP ... IF EXISTS + CREATE). Não edita as migrations anteriores.
-- Tolerante a dados existentes: a CHECK do aviso de privacidade entra NOT VALID (vale para escritas novas;
-- linhas antigas não são reprovadas). Para validar depois de corrigir os dados:
--   ALTER TABLE "captacao_agendas" VALIDATE CONSTRAINT "captacao_agendas_active_privacy_notice_check";

-- ─── Aviso de privacidade obrigatório em agenda ACTIVE (LGPD C1) ─────────────
-- O mínimo de caracteres (200) é regra da aplicação (shared/captacao.ts); o banco só barra o vazio.
DO $$ BEGIN
    ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_active_privacy_notice_check"
        CHECK ("status" <> 'ACTIVE' OR length(trim(coalesce("privacy_notice", ''))) > 0) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ─── Versões imutáveis do aviso (prova de consentimento, LGPD A1) ────────────
CREATE TABLE IF NOT EXISTS "captacao_consent_versions" (
    "id" SERIAL NOT NULL,
    "agenda_id" INTEGER NOT NULL,
    "version" TEXT NOT NULL,
    "notice_text" TEXT NOT NULL,
    "notice_sha256" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_consent_versions_pkey" PRIMARY KEY ("id")
);

-- Só antes da 20261029000004 (sem a coluna "kind"): lá este índice é trocado por (agenda_id, kind, version)
-- e PRIVACY/HEALTH/GUARDIAN passam a dividir a mesma versão; recriá-lo numa re-execução falharia.
DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'captacao_consent_versions' AND column_name = 'kind'
    ) THEN
        CREATE UNIQUE INDEX IF NOT EXISTS "captacao_consent_versions_agenda_id_version_key"
            ON "captacao_consent_versions"("agenda_id", "version");
    END IF;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_consent_versions" ADD CONSTRAINT "captacao_consent_versions_agenda_id_fkey"
        FOREIGN KEY ("agenda_id") REFERENCES "captacao_agendas"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_consent_versions" ADD CONSTRAINT "captacao_consent_versions_sha_check"
        CHECK ("notice_sha256" ~ '^[a-f0-9]{64}$' AND length(trim("notice_text")) > 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Imutável: UPDATE é sempre rejeitado. DELETE fica liberado só para o CASCADE da exclusão de agenda
-- (que o FK RESTRICT de captacao_agendamentos já impede quando houver agendamento).
CREATE OR REPLACE FUNCTION "captacao_consent_versions_immutable"() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'captacao_consent_versions é imutável';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "captacao_consent_versions_no_update" ON "captacao_consent_versions";
CREATE TRIGGER "captacao_consent_versions_no_update"
    BEFORE UPDATE ON "captacao_consent_versions"
    FOR EACH ROW EXECUTE FUNCTION "captacao_consent_versions_immutable"();

-- Backfill: a versão vigente de cada agenda com aviso vira a primeira prova (idempotente: ON CONFLICT).
INSERT INTO "captacao_consent_versions" ("agenda_id", "version", "notice_text", "notice_sha256")
SELECT "id", "consent_version", "privacy_notice", encode(sha256(convert_to("privacy_notice", 'UTF8')), 'hex')
FROM "captacao_agendas"
WHERE length(trim(coalesce("privacy_notice", ''))) > 0
ON CONFLICT DO NOTHING; -- sem alvo: vale para (agenda_id, version) e para (agenda_id, kind, version) da 0004

-- Agendamento guarda o hash do texto aceito (linhas antigas ficam NULL: o texto exato não é conhecido).
ALTER TABLE "captacao_agendamentos" ADD COLUMN IF NOT EXISTS "consent_notice_sha256" TEXT;

-- ─── Busca por pessoa (LGPD A3) e teto por IP (SEC A1) ──────────────────────
CREATE INDEX IF NOT EXISTS "captacao_agendamentos_person_key_idx" ON "captacao_agendamentos"("person_key");
CREATE INDEX IF NOT EXISTS "captacao_agendamentos_agenda_id_ip_hash_slot_date_idx"
    ON "captacao_agendamentos"("agenda_id", "ip_hash", "slot_date");

-- ─── Teto de e-mails por destinatário/dia (SEC A2) ──────────────────────────
CREATE INDEX IF NOT EXISTS "captacao_email_outbox_to_email_created_at_idx"
    ON "captacao_email_outbox"("to_email", "created_at");

-- ─── Auditoria persistente (LGPD M1): só ids, sem dado pessoal, sem FK ───────
CREATE TABLE IF NOT EXISTS "captacao_audit_log" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER,
    "action" TEXT NOT NULL,
    "agenda_id" INTEGER,
    "agendamento_id" INTEGER,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_audit_log_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "captacao_audit_log_at_idx" ON "captacao_audit_log"("at");
CREATE INDEX IF NOT EXISTS "captacao_audit_log_agendamento_id_idx" ON "captacao_audit_log"("agendamento_id");

-- Mesmo conjunto de services/captacaoAudit.ts (AUDIT_ACTIONS).
ALTER TABLE "captacao_audit_log" DROP CONSTRAINT IF EXISTS "captacao_audit_log_action_check";
ALTER TABLE "captacao_audit_log" ADD CONSTRAINT "captacao_audit_log_action_check"
    CHECK ("action" IN ('LIST_APPOINTMENTS', 'VIEW_APPOINTMENT', 'CANCEL_APPOINTMENT', 'BULK_CANCEL_BY_IP',
                        'SET_ATTENDANCE', 'RESEND_EMAIL', 'ANONYMIZE_APPOINTMENT', 'PERSON_SEARCH', 'SELF_ERASE'));
