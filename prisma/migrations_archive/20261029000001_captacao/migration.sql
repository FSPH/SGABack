-- Módulo Captação: agendas, regras, bloqueios, questionário versionado, agendamentos, respostas e outbox de e-mail.
-- Idempotente (CREATE ... IF NOT EXISTS + constraints em DO/EXCEPTION). Sem enums nativos: status/kind são TEXT + CHECK
-- (evita a classe de bug "ALTER TYPE preso a índice parcial"). Sem backfill: tabelas novas.
-- unit_id/service_id sem FK (mesmo padrão de services.unit_id); a aplicação valida serviço x unidade.

-- ─── Tabelas ────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS "captacao_agendas" (
    "id" SERIAL NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "unit_id" INTEGER NOT NULL,
    "service_id" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "timezone" TEXT NOT NULL DEFAULT 'America/Sao_Paulo',
    "slot_interval_minutes" INTEGER NOT NULL,
    "slot_capacity" INTEGER NOT NULL,
    "daily_capacity" INTEGER,
    "min_advance_minutes" INTEGER NOT NULL DEFAULT 0,
    "max_advance_days" INTEGER NOT NULL DEFAULT 30,
    "instructions" TEXT,
    "required_fields" JSONB NOT NULL DEFAULT '{}',
    "privacy_notice" TEXT,
    "consent_version" TEXT NOT NULL,
    "published_questionnaire_id" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_agendas_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "captacao_agenda_regras" (
    "id" SERIAL NOT NULL,
    "agenda_id" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "weekday" INTEGER,
    "date" DATE,
    "start_time" TEXT NOT NULL,
    "end_time" TEXT NOT NULL,
    "slot_interval_minutes" INTEGER,
    "slot_capacity" INTEGER,
    "daily_capacity" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_agenda_regras_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "captacao_bloqueios" (
    "id" SERIAL NOT NULL,
    "agenda_id" INTEGER NOT NULL,
    "date" DATE NOT NULL,
    "start_time" TEXT,
    "end_time" TEXT,
    "reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_bloqueios_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "captacao_questionarios" (
    "id" SERIAL NOT NULL,
    "agenda_id" INTEGER NOT NULL,
    "version" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "title" TEXT,
    "published_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_questionarios_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "captacao_perguntas" (
    "id" SERIAL NOT NULL,
    "questionario_id" INTEGER NOT NULL,
    "key" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "help_text" TEXT,
    "type" TEXT NOT NULL,
    "required" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_perguntas_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "captacao_opcoes" (
    "id" SERIAL NOT NULL,
    "pergunta_id" INTEGER NOT NULL,
    "value" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_opcoes_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "captacao_regras_inelegibilidade" (
    "id" SERIAL NOT NULL,
    "questionario_id" INTEGER NOT NULL,
    "pergunta_id" INTEGER NOT NULL,
    "operator" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "description" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_regras_inelegibilidade_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "captacao_agendamentos" (
    "id" SERIAL NOT NULL,
    "agenda_id" INTEGER NOT NULL,
    "questionario_id" INTEGER,
    "slot_start" TIMESTAMPTZ(3) NOT NULL,
    "slot_date" DATE NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'AGENDADO',
    "token_hash" TEXT NOT NULL,
    "person_key" TEXT NOT NULL,
    "donor_name" TEXT,
    "donor_email" TEXT,
    "donor_phone" TEXT,
    "donor_cpf" TEXT,
    "donor_birth_date" DATE,
    "consent_version" TEXT NOT NULL,
    "consent_at" TIMESTAMPTZ(3) NOT NULL,
    "ip_hash" TEXT,
    "cancelled_at" TIMESTAMPTZ(3),
    "anonymized_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_agendamentos_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "captacao_respostas" (
    "id" SERIAL NOT NULL,
    "agendamento_id" INTEGER NOT NULL,
    "pergunta_id" INTEGER NOT NULL,
    "value" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_respostas_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "captacao_email_outbox" (
    "id" SERIAL NOT NULL,
    "agendamento_id" INTEGER,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "to_email" TEXT,
    "subject" TEXT,
    "html_body" TEXT,
    "text_body" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_error" TEXT,
    "sent_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_email_outbox_pkey" PRIMARY KEY ("id")
);

-- ─── Índices (espelham o schema.prisma) ─────────────────────────────────────

CREATE UNIQUE INDEX IF NOT EXISTS "captacao_agendas_slug_key" ON "captacao_agendas"("slug");
CREATE INDEX IF NOT EXISTS "captacao_agendas_status_idx" ON "captacao_agendas"("status");
CREATE INDEX IF NOT EXISTS "captacao_agendas_unit_id_idx" ON "captacao_agendas"("unit_id");
CREATE INDEX IF NOT EXISTS "captacao_agenda_regras_agenda_id_idx" ON "captacao_agenda_regras"("agenda_id");
CREATE INDEX IF NOT EXISTS "captacao_bloqueios_agenda_id_date_idx" ON "captacao_bloqueios"("agenda_id", "date");
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_questionarios_agenda_id_version_key" ON "captacao_questionarios"("agenda_id", "version");
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_perguntas_questionario_id_key_key" ON "captacao_perguntas"("questionario_id", "key");
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_opcoes_pergunta_id_value_key" ON "captacao_opcoes"("pergunta_id", "value");
CREATE INDEX IF NOT EXISTS "captacao_regras_inelegibilidade_questionario_id_idx" ON "captacao_regras_inelegibilidade"("questionario_id");
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_agendamentos_token_hash_key" ON "captacao_agendamentos"("token_hash");
CREATE INDEX IF NOT EXISTS "captacao_agendamentos_agenda_id_slot_date_status_idx" ON "captacao_agendamentos"("agenda_id", "slot_date", "status");
CREATE INDEX IF NOT EXISTS "captacao_agendamentos_agenda_id_slot_start_idx" ON "captacao_agendamentos"("agenda_id", "slot_start");
CREATE INDEX IF NOT EXISTS "captacao_agendamentos_created_at_idx" ON "captacao_agendamentos"("created_at");
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_respostas_agendamento_id_pergunta_id_key" ON "captacao_respostas"("agendamento_id", "pergunta_id");
CREATE INDEX IF NOT EXISTS "captacao_email_outbox_status_next_attempt_at_idx" ON "captacao_email_outbox"("status", "next_attempt_at");
CREATE INDEX IF NOT EXISTS "captacao_email_outbox_agendamento_id_idx" ON "captacao_email_outbox"("agendamento_id");

-- ─── Índices parciais (só aqui: o Prisma não os modela) ─────────────────────
-- Predicados em TEXT (sem enum), seguros para futuros ALTER de tipo.

-- Mesma pessoa (personKey HMAC) só tem um agendamento ativo por agenda/dia. Última barreira contra corrida.
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_agendamentos_person_day_active_key"
    ON "captacao_agendamentos"("agenda_id", "person_key", "slot_date") WHERE "status" = 'AGENDADO';
-- No máximo um rascunho e um publicado por agenda.
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_questionarios_one_draft_key"
    ON "captacao_questionarios"("agenda_id") WHERE "status" = 'DRAFT';
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_questionarios_one_published_key"
    ON "captacao_questionarios"("agenda_id") WHERE "status" = 'PUBLISHED';

-- ─── Foreign keys ───────────────────────────────────────────────────────────

DO $$ BEGIN
    ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_published_questionnaire_id_fkey"
        FOREIGN KEY ("published_questionnaire_id") REFERENCES "captacao_questionarios"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_agenda_regras" ADD CONSTRAINT "captacao_agenda_regras_agenda_id_fkey"
        FOREIGN KEY ("agenda_id") REFERENCES "captacao_agendas"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_bloqueios" ADD CONSTRAINT "captacao_bloqueios_agenda_id_fkey"
        FOREIGN KEY ("agenda_id") REFERENCES "captacao_agendas"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_questionarios" ADD CONSTRAINT "captacao_questionarios_agenda_id_fkey"
        FOREIGN KEY ("agenda_id") REFERENCES "captacao_agendas"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_perguntas" ADD CONSTRAINT "captacao_perguntas_questionario_id_fkey"
        FOREIGN KEY ("questionario_id") REFERENCES "captacao_questionarios"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_opcoes" ADD CONSTRAINT "captacao_opcoes_pergunta_id_fkey"
        FOREIGN KEY ("pergunta_id") REFERENCES "captacao_perguntas"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_regras_inelegibilidade" ADD CONSTRAINT "captacao_regras_inelegibilidade_questionario_id_fkey"
        FOREIGN KEY ("questionario_id") REFERENCES "captacao_questionarios"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_regras_inelegibilidade" ADD CONSTRAINT "captacao_regras_inelegibilidade_pergunta_id_fkey"
        FOREIGN KEY ("pergunta_id") REFERENCES "captacao_perguntas"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Agendamento barra a exclusão da agenda/questionário (não orfana nem reescreve o passado).
DO $$ BEGIN
    ALTER TABLE "captacao_agendamentos" ADD CONSTRAINT "captacao_agendamentos_agenda_id_fkey"
        FOREIGN KEY ("agenda_id") REFERENCES "captacao_agendas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_agendamentos" ADD CONSTRAINT "captacao_agendamentos_questionario_id_fkey"
        FOREIGN KEY ("questionario_id") REFERENCES "captacao_questionarios"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_respostas" ADD CONSTRAINT "captacao_respostas_agendamento_id_fkey"
        FOREIGN KEY ("agendamento_id") REFERENCES "captacao_agendamentos"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_respostas" ADD CONSTRAINT "captacao_respostas_pergunta_id_fkey"
        FOREIGN KEY ("pergunta_id") REFERENCES "captacao_perguntas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_email_outbox" ADD CONSTRAINT "captacao_email_outbox_agendamento_id_fkey"
        FOREIGN KEY ("agendamento_id") REFERENCES "captacao_agendamentos"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ─── CHECKs (mesmos limites do zod em src/shared/captacao.ts) ───────────────

DO $$ BEGIN
    ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_status_check"
        CHECK ("status" IN ('DRAFT', 'ACTIVE', 'INACTIVE'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_slug_check"
        CHECK ("slug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length("slug") <= 80);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_capacity_check"
        CHECK ("slot_interval_minutes" BETWEEN 5 AND 720
           AND "slot_capacity" >= 1
           AND ("daily_capacity" IS NULL OR "daily_capacity" >= 1)
           AND "min_advance_minutes" >= 0
           AND "max_advance_days" BETWEEN 1 AND 365);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_agenda_regras" ADD CONSTRAINT "captacao_agenda_regras_kind_check"
        CHECK (("kind" = 'WEEKLY' AND "weekday" BETWEEN 0 AND 6 AND "date" IS NULL)
            OR ("kind" = 'DATE' AND "date" IS NOT NULL AND "weekday" IS NULL));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_agenda_regras" ADD CONSTRAINT "captacao_agenda_regras_time_check"
        CHECK ("start_time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
           AND "end_time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
           AND "start_time" < "end_time");
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_agenda_regras" ADD CONSTRAINT "captacao_agenda_regras_override_check"
        CHECK (("slot_interval_minutes" IS NULL OR "slot_interval_minutes" BETWEEN 5 AND 720)
           AND ("slot_capacity" IS NULL OR "slot_capacity" >= 1)
           AND ("daily_capacity" IS NULL OR "daily_capacity" >= 1));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_bloqueios" ADD CONSTRAINT "captacao_bloqueios_time_check"
        CHECK (("start_time" IS NULL AND "end_time" IS NULL)
            OR ("start_time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
                AND "end_time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
                AND "start_time" < "end_time"));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_questionarios" ADD CONSTRAINT "captacao_questionarios_status_check"
        CHECK ("status" IN ('DRAFT', 'PUBLISHED', 'ARCHIVED') AND "version" >= 1);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_perguntas" ADD CONSTRAINT "captacao_perguntas_type_check"
        CHECK ("type" IN ('BOOLEAN', 'SINGLE_CHOICE', 'MULTI_CHOICE', 'NUMBER', 'TEXT'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_regras_inelegibilidade" ADD CONSTRAINT "captacao_regras_inelegibilidade_operator_check"
        CHECK ("operator" IN ('EQ', 'NEQ', 'IN', 'GT', 'GTE', 'LT', 'LTE'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_agendamentos" ADD CONSTRAINT "captacao_agendamentos_status_check"
        CHECK ("status" IN ('AGENDADO', 'CANCELADO', 'COMPARECEU', 'FALTOU'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_email_outbox" ADD CONSTRAINT "captacao_email_outbox_kind_status_check"
        CHECK ("kind" IN ('CONFIRMATION', 'CANCELLATION')
           AND "status" IN ('PENDING', 'SENT', 'FAILED')
           AND "attempts" >= 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
