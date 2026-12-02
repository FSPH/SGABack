-- Captação: confirmação por e-mail (double opt-in), faixa etária por agenda, consentimento separado para
-- dados de saúde e autorização do responsável legal.
-- Idempotente (ADD COLUMN IF NOT EXISTS / DROP ... IF EXISTS + ADD / DO-EXCEPTION). Não edita as anteriores.
-- Tolerante a dados existentes: CHECKs que dependem de conteúdo novo entram NOT VALID (valem para escritas
-- novas). Para validar depois de corrigir os dados:
--   ALTER TABLE "captacao_agendas" VALIDATE CONSTRAINT "captacao_agendas_active_health_consent_check";
--   ALTER TABLE "captacao_agendas" VALIDATE CONSTRAINT "captacao_agendas_active_guardian_consent_check";

-- ─── Agenda: faixa etária, menores, textos de consentimento ──────────────────
ALTER TABLE "captacao_agendas" ADD COLUMN IF NOT EXISTS "min_age" INTEGER;
ALTER TABLE "captacao_agendas" ADD COLUMN IF NOT EXISTS "max_age" INTEGER;
ALTER TABLE "captacao_agendas" ADD COLUMN IF NOT EXISTS "accepts_minors" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "captacao_agendas" ADD COLUMN IF NOT EXISTS "health_consent_text" TEXT;
ALTER TABLE "captacao_agendas" ADD COLUMN IF NOT EXISTS "guardian_consent_text" TEXT;

-- Mesmos limites de LIMITS.age em src/shared/captacao.ts.
ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_age_check";
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_age_check"
    CHECK (("min_age" IS NULL OR "min_age" BETWEEN 0 AND 120)
       AND ("max_age" IS NULL OR "max_age" BETWEEN 0 AND 120)
       AND ("min_age" IS NULL OR "max_age" IS NULL OR "min_age" <= "max_age"));

-- Agenda ACTIVE com questionário publicado exige o texto do consentimento de saúde.
DO $$ BEGIN
    ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_active_health_consent_check"
        CHECK ("status" <> 'ACTIVE' OR "published_questionnaire_id" IS NULL
               OR length(trim(coalesce("health_consent_text", ''))) > 0) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Agenda ACTIVE que aceita menores (accepts_minors ou min_age < 18) exige o texto de autorização do responsável.
DO $$ BEGIN
    ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_active_guardian_consent_check"
        CHECK ("status" <> 'ACTIVE'
               OR NOT ("accepts_minors" OR coalesce("min_age", 18) < 18)
               OR length(trim(coalesce("guardian_consent_text", ''))) > 0) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ─── Versões do consentimento por tipo de texto ──────────────────────────────
-- PRIVACY (aviso), HEALTH (dados de saúde), GUARDIAN (responsável). Todas compartilham a consent_version
-- da agenda: mudar qualquer um dos textos sobe a versão. Linhas antigas são PRIVACY (DEFAULT).
-- ADD COLUMN com DEFAULT não dispara o trigger de imutabilidade (é DDL, não UPDATE de linha).
ALTER TABLE "captacao_consent_versions" ADD COLUMN IF NOT EXISTS "kind" TEXT NOT NULL DEFAULT 'PRIVACY';

ALTER TABLE "captacao_consent_versions" DROP CONSTRAINT IF EXISTS "captacao_consent_versions_kind_check";
ALTER TABLE "captacao_consent_versions" ADD CONSTRAINT "captacao_consent_versions_kind_check"
    CHECK ("kind" IN ('PRIVACY', 'HEALTH', 'GUARDIAN'));

DROP INDEX IF EXISTS "captacao_consent_versions_agenda_id_version_key";
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_consent_versions_agenda_id_kind_version_key"
    ON "captacao_consent_versions"("agenda_id", "kind", "version");

-- ─── Agendamento: confirmação por e-mail e provas de consentimento ──────────
ALTER TABLE "captacao_agendamentos" ADD COLUMN IF NOT EXISTS "confirm_expires_at" TIMESTAMPTZ(3);
ALTER TABLE "captacao_agendamentos" ADD COLUMN IF NOT EXISTS "confirmed_at" TIMESTAMPTZ(3);
ALTER TABLE "captacao_agendamentos" ADD COLUMN IF NOT EXISTS "health_consent_at" TIMESTAMPTZ(3);
ALTER TABLE "captacao_agendamentos" ADD COLUMN IF NOT EXISTS "health_consent_sha256" TEXT;
ALTER TABLE "captacao_agendamentos" ADD COLUMN IF NOT EXISTS "guardian_consent_at" TIMESTAMPTZ(3);
ALTER TABLE "captacao_agendamentos" ADD COLUMN IF NOT EXISTS "guardian_consent_sha256" TEXT;

-- Mesmo conjunto de APPOINTMENT_STATUSES (src/shared/captacao.ts).
ALTER TABLE "captacao_agendamentos" DROP CONSTRAINT IF EXISTS "captacao_agendamentos_status_check";
ALTER TABLE "captacao_agendamentos" ADD CONSTRAINT "captacao_agendamentos_status_check"
    CHECK ("status" IN ('PENDENTE_CONFIRMACAO', 'AGENDADO', 'CANCELADO', 'COMPARECEU', 'FALTOU', 'EXPIRADO'));

-- Pendente sempre tem prazo de confirmação.
DO $$ BEGIN
    ALTER TABLE "captacao_agendamentos" ADD CONSTRAINT "captacao_agendamentos_pending_expiry_check"
        CHECK ("status" <> 'PENDENTE_CONFIRMACAO' OR "confirm_expires_at" IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Pessoa/dia: o pendente também segura a vaga. Pendente vencido é marcado EXPIRADO com a agenda travada
-- antes de qualquer checagem (services/captacaoBooking.ts), então não bloqueia um novo pedido.
-- Hoje só há linhas AGENDADO: o predicado novo é um superconjunto e não gera violação.
DROP INDEX IF EXISTS "captacao_agendamentos_person_day_active_key";
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_agendamentos_person_day_active_key"
    ON "captacao_agendamentos"("agenda_id", "person_key", "slot_date")
    WHERE "status" IN ('AGENDADO', 'PENDENTE_CONFIRMACAO');

-- Varredura de pendentes vencidos (a cada poucos minutos).
CREATE INDEX IF NOT EXISTS "captacao_agendamentos_pending_expiry_idx"
    ON "captacao_agendamentos"("confirm_expires_at") WHERE "status" = 'PENDENTE_CONFIRMACAO';

-- ─── Outbox: e-mail com o link de confirmação ───────────────────────────────
ALTER TABLE "captacao_email_outbox" DROP CONSTRAINT IF EXISTS "captacao_email_outbox_kind_status_check";
ALTER TABLE "captacao_email_outbox" ADD CONSTRAINT "captacao_email_outbox_kind_status_check"
    CHECK ("kind" IN ('CONFIRMATION_REQUEST', 'CONFIRMATION', 'CANCELLATION')
       AND "status" IN ('PENDING', 'SENDING', 'SENT', 'FAILED', 'SKIPPED')
       AND "attempts" >= 0);
