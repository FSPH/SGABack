-- Captação: aviso de privacidade, consentimento de saúde e autorização do responsável passam a ser
-- configuração GLOBAL (Admin > Configurações), versionada e imutável. Só global (sem override por agenda).
-- ADITIVA e idempotente (CREATE ... IF NOT EXISTS / DO-EXCEPTION / DROP TRIGGER IF EXISTS + CREATE).
-- NÃO dropa as colunas legadas da agenda (privacy_notice, consent_version, health_consent_text,
-- guardian_consent_text), NÃO toca captacao_consent_versions nem os shas dos agendamentos existentes.
-- O global nasce VAZIO (sem seed): enquanto vazio, nenhuma agenda é oferecida ao público (fail-closed).
-- Ordem de deploy: esta migration -> texto global em Admin > Configurações -> código novo -> 20261030000004.

-- ─── Versões globais imutáveis (prova de consentimento) ──────────────────────
-- Uma linha por tipo NÃO vazio; os tipos de uma mesma alteração compartilham a mesma version ("G-<n>").
CREATE TABLE IF NOT EXISTS "captacao_global_consent_versions" (
    "id" SERIAL NOT NULL,
    "kind" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "notice_text" TEXT NOT NULL,
    "notice_sha256" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by_user_id" INTEGER,

    CONSTRAINT "captacao_global_consent_versions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "captacao_global_consent_versions_kind_version_key"
    ON "captacao_global_consent_versions"("kind", "version");

DO $$ BEGIN
    ALTER TABLE "captacao_global_consent_versions" ADD CONSTRAINT "captacao_global_consent_versions_kind_check"
        CHECK ("kind" IN ('PRIVACY', 'HEALTH', 'GUARDIAN'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Mesmo formato da tabela por agenda (captacao_consent_versions_sha_check) + prefixo G-<n> + teto de 20k.
DO $$ BEGIN
    ALTER TABLE "captacao_global_consent_versions" ADD CONSTRAINT "captacao_global_consent_versions_sha_check"
        CHECK ("notice_sha256" ~ '^[a-f0-9]{64}$'
           AND length(trim("notice_text")) > 0
           AND char_length("notice_text") <= 20000
           AND "version" ~ '^G-[0-9]+$');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Imutável: UPDATE e DELETE sempre rejeitados (não há CASCADE de agenda aqui; a prova nunca some).
CREATE OR REPLACE FUNCTION "captacao_global_consent_versions_immutable"() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'captacao_global_consent_versions é imutável (% bloqueado)', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "captacao_global_consent_versions_immutable" ON "captacao_global_consent_versions";
CREATE TRIGGER "captacao_global_consent_versions_immutable"
    BEFORE UPDATE OR DELETE ON "captacao_global_consent_versions"
    FOR EACH ROW EXECUTE FUNCTION "captacao_global_consent_versions_immutable"();

-- ─── Ponteiro da versão vigente (linha única) ────────────────────────────────
-- Alvo de lock: o PUT global faz SELECT ... FOR UPDATE; o POST de agendamento faz FOR SHARE (antes de
-- travar a agenda), então a troca de versão e a criação de agendamento nunca se cruzam.
CREATE TABLE IF NOT EXISTS "captacao_global_consent_head" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "current_version" TEXT,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_by" INTEGER,

    CONSTRAINT "captacao_global_consent_head_pkey" PRIMARY KEY ("id")
);

DO $$ BEGIN
    ALTER TABLE "captacao_global_consent_head" ADD CONSTRAINT "captacao_global_consent_head_single_row_check"
        CHECK ("id" = 1);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Linha única, vazia (sem texto: o jurídico escolhe o texto e o admin cadastra pela tela).
INSERT INTO "captacao_global_consent_head" ("id") VALUES (1) ON CONFLICT DO NOTHING;

-- ─── Agendamento: de onde veio o consentimento ───────────────────────────────
-- AGENDA = texto por agenda (legado, linhas existentes); GLOBAL = versão global (aponta a linha PRIVACY).
ALTER TABLE "captacao_agendamentos" ADD COLUMN IF NOT EXISTS "consent_source" TEXT NOT NULL DEFAULT 'AGENDA';
ALTER TABLE "captacao_agendamentos" ADD COLUMN IF NOT EXISTS "consent_global_version_id" INTEGER;

DO $$ BEGIN
    ALTER TABLE "captacao_agendamentos" ADD CONSTRAINT "captacao_agendamentos_consent_source_check"
        CHECK ("consent_source" IN ('AGENDA', 'GLOBAL')
           AND ("consent_source" = 'AGENDA' OR "consent_global_version_id" IS NOT NULL));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "captacao_agendamentos" ADD CONSTRAINT "captacao_agendamentos_consent_global_version_id_fkey"
        FOREIGN KEY ("consent_global_version_id") REFERENCES "captacao_global_consent_versions"("id")
        ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS "captacao_agendamentos_consent_global_version_id_idx"
    ON "captacao_agendamentos"("consent_global_version_id");

-- ─── Agenda: default para o INSERT do código novo (que não envia mais os textos/versão) ─────────────
-- consent_version era NOT NULL sem default. Mantém NOT NULL (o código antigo continua válido) e ganha um
-- default inerte; privacy_notice / health_consent_text / guardian_consent_text já são nuláveis.
ALTER TABLE "captacao_agendas" ALTER COLUMN "consent_version" SET DEFAULT 'legacy';

-- Reversão manual (só com o código antigo no ar e sem agendamentos GLOBAL; as versões são prova e não se apagam):
--   ALTER TABLE "captacao_agendas" ALTER COLUMN "consent_version" DROP DEFAULT;
