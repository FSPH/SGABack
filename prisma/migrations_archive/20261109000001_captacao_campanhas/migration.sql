-- Captação: campanhas (ação de coleta/divulgação) e vínculo 1:N com as agendas.
-- ADITIVA e idempotente (CREATE ... IF NOT EXISTS, ADD COLUMN IF NOT EXISTS; CHECKs recriadas com DROP ... IF EXISTS;
-- FK em bloco DO). Não edita migrations anteriores nem apaga dados.
-- APLICAR ANTES do código novo (o código lê captacao_agendas.campanha_id em TODA consulta de agenda e grava as novas ações
-- de auditoria). O código antigo continua funcionando com a migration aplicada (ignora a tabela e a coluna).
--   captacao_campanhas: INTERNA. O período e o status limitam as agendas vinculadas (regra no código: shared/captacaoCampanha.ts).
--   captacao_agendas.campanha_id: 1:N (NÃO único), FK ON DELETE RESTRICT: campanha com agenda não é excluída.
--   unit_id/service_id sem FK (como em captacao_agendas).
-- Reversão (manual, se preciso), NESTA ordem, senão a CHECK anterior falha com linhas que ela não aceita:
--   1) DELETE FROM captacao_audit_log WHERE action IN ('CREATE_CAMPAIGN','UPDATE_CAMPAIGN','DELETE_CAMPAIGN',
--      'SET_CAMPAIGN_STATUS','GENERATE_CAMPAIGN_AGENDA');
--   2) recolocar a CHECK de ações da auditoria anterior (migration 20261108000001);
--   3) ALTER TABLE captacao_agendas DROP COLUMN campanha_id;  (as agendas deixam de ser limitadas pela campanha)
--   4) DROP TABLE captacao_campanhas;

CREATE TABLE IF NOT EXISTS "captacao_campanhas" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "campaign_code" TEXT NOT NULL,
    "action_type" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "description" TEXT,
    "public_text" TEXT,
    "starts_on" DATE NOT NULL,
    "ends_on" DATE NOT NULL,
    "timezone" TEXT NOT NULL DEFAULT 'America/Sao_Paulo',
    "booking_opens_at" TIMESTAMPTZ(3),
    "booking_closes_at" TIMESTAMPTZ(3),
    "unit_id" INTEGER NOT NULL,
    "service_id" INTEGER NOT NULL,
    "location_type" TEXT NOT NULL,
    "address_line" TEXT,
    "address_number" TEXT,
    "address_complement" TEXT,
    "district" TEXT,
    "city" TEXT,
    "state" TEXT,
    "zip" TEXT,
    "location_notes" TEXT,
    "goal_donors" INTEGER NOT NULL,
    "goal_bags" INTEGER,
    "goal_appointments" INTEGER,
    "goal_first_time_pct" INTEGER,
    "goal_by_blood_type" JSONB,
    "min_age" INTEGER,
    "max_age" INTEGER,
    "accepts_minors" BOOLEAN NOT NULL DEFAULT false,
    "min_weight_kg" INTEGER,
    "priority_blood_types" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "audience_kind" TEXT NOT NULL DEFAULT 'ABERTO',
    "pre_donation_guidance" TEXT,
    "coordinator_name" TEXT NOT NULL,
    "coordinator_email" TEXT,
    "coordinator_phone" TEXT,
    "responsible_user_id" INTEGER,
    "partner_name" TEXT,
    "partner_logo_url" TEXT,
    "utm_source" TEXT,
    "utm_medium" TEXT,
    "utm_campaign" TEXT,
    "material_urls" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "internal_notes" TEXT,
    "budget_planned" DECIMAL(12,2),
    "budget_actual" DECIMAL(12,2),
    "created_by" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_campanhas_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "captacao_campanhas_slug_key" ON "captacao_campanhas"("slug");
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_campanhas_campaign_code_key" ON "captacao_campanhas"("campaign_code");
CREATE INDEX IF NOT EXISTS "captacao_campanhas_status_idx" ON "captacao_campanhas"("status");
CREATE INDEX IF NOT EXISTS "captacao_campanhas_unit_id_idx" ON "captacao_campanhas"("unit_id");
CREATE INDEX IF NOT EXISTS "captacao_campanhas_starts_on_ends_on_idx" ON "captacao_campanhas"("starts_on", "ends_on");

-- Domínios fechados (espelham shared/captacaoCampanha.ts).
ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_status_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_status_check"
    CHECK ("status" IN ('DRAFT', 'ACTIVE', 'PAUSED', 'ENDED', 'CANCELLED'));

ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_action_type_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_action_type_check"
    CHECK ("action_type" IN ('COLETA_EXTERNA_MOVEL', 'MUTIRAO', 'CAMPANHA_ONLINE', 'FIXA_NO_HEMOCENTRO',
                             'ESTOQUE_CRITICO', 'DATA_COMEMORATIVA', 'OUTRO'));

ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_location_type_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_location_type_check"
    CHECK ("location_type" IN ('UNIDADE_FIXA', 'UNIDADE_MOVEL', 'PARCEIRO'));

ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_audience_kind_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_audience_kind_check"
    CHECK ("audience_kind" IN ('ABERTO', 'FECHADO_PARCEIRO'));

-- Período e janela de inscrição.
ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_period_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_period_check"
    CHECK ("ends_on" >= "starts_on");

ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_booking_window_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_booking_window_check"
    CHECK ("booking_opens_at" IS NULL OR "booking_closes_at" IS NULL OR "booking_closes_at" > "booking_opens_at");

-- Metas (positivas; só indicador) e público.
ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_goals_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_goals_check"
    CHECK ("goal_donors" > 0 AND "goal_donors" <= 1000000
       AND ("goal_bags" IS NULL OR ("goal_bags" > 0 AND "goal_bags" <= 1000000))
       AND ("goal_appointments" IS NULL OR ("goal_appointments" > 0 AND "goal_appointments" <= 1000000))
       AND ("goal_first_time_pct" IS NULL OR ("goal_first_time_pct" >= 0 AND "goal_first_time_pct" <= 100)));

ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_goal_by_blood_type_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_goal_by_blood_type_check"
    CHECK ("goal_by_blood_type" IS NULL OR jsonb_typeof("goal_by_blood_type") = 'object');

ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_age_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_age_check"
    CHECK (("min_age" IS NULL OR ("min_age" >= 0 AND "min_age" <= 120))
       AND ("max_age" IS NULL OR ("max_age" >= 0 AND "max_age" <= 120))
       AND ("min_age" IS NULL OR "max_age" IS NULL OR "min_age" <= "max_age"));

ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_min_weight_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_min_weight_check"
    CHECK ("min_weight_kg" IS NULL OR ("min_weight_kg" > 0 AND "min_weight_kg" <= 300));

ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_blood_types_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_blood_types_check"
    CHECK ("priority_blood_types" <@ ARRAY['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-']::TEXT[]);

-- Orçamento (não negativo).
ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_budget_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_budget_check"
    CHECK (("budget_planned" IS NULL OR "budget_planned" >= 0) AND ("budget_actual" IS NULL OR "budget_actual" >= 0));

-- Tamanhos (espelham LIMITS.campaign em shared/captacao.ts).
ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_len_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_len_check"
    CHECK (char_length("name") BETWEEN 2 AND 150
       AND char_length("slug") BETWEEN 2 AND 80
       AND char_length("campaign_code") BETWEEN 3 AND 20
       AND char_length("timezone") <= 64
       AND char_length("coordinator_name") BETWEEN 2 AND 120
       AND ("description" IS NULL OR char_length("description") <= 2000)
       AND ("public_text" IS NULL OR char_length("public_text") <= 5000)
       AND ("location_notes" IS NULL OR char_length("location_notes") <= 1000)
       AND ("pre_donation_guidance" IS NULL OR char_length("pre_donation_guidance") <= 3000)
       AND ("internal_notes" IS NULL OR char_length("internal_notes") <= 5000)
       AND ("address_line" IS NULL OR char_length("address_line") <= 200)
       AND ("address_number" IS NULL OR char_length("address_number") <= 20)
       AND ("address_complement" IS NULL OR char_length("address_complement") <= 100)
       AND ("district" IS NULL OR char_length("district") <= 100)
       AND ("city" IS NULL OR char_length("city") <= 100)
       AND ("state" IS NULL OR char_length("state") = 2)
       AND ("zip" IS NULL OR char_length("zip") = 8)
       AND ("coordinator_email" IS NULL OR char_length("coordinator_email") <= 254)
       AND ("coordinator_phone" IS NULL OR char_length("coordinator_phone") <= 30)
       AND ("partner_name" IS NULL OR char_length("partner_name") <= 120)
       AND ("partner_logo_url" IS NULL OR (char_length("partner_logo_url") <= 500 AND "partner_logo_url" LIKE 'https://%'))
       AND ("utm_source" IS NULL OR char_length("utm_source") <= 100)
       AND ("utm_medium" IS NULL OR char_length("utm_medium") <= 100)
       AND ("utm_campaign" IS NULL OR char_length("utm_campaign") <= 100)
       AND cardinality("material_urls") <= 20);

-- Materiais: TODO elemento é https:// e cabe em LIMITS.campaign.url (CHECK não aceita subquery: função IMMUTABLE).
CREATE OR REPLACE FUNCTION captacao_urls_all_https(urls TEXT[]) RETURNS BOOLEAN
    LANGUAGE sql IMMUTABLE AS
$fn$ SELECT NOT EXISTS (SELECT 1 FROM unnest(urls) AS u WHERE u IS NULL OR u NOT LIKE 'https://%' OR char_length(u) > 500) $fn$;

ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_material_urls_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_material_urls_check"
    CHECK ("material_urls" IS NULL OR captacao_urls_all_https("material_urls"));

-- Vínculo 1:N com a agenda (NÃO único). FK RESTRICT: campanha com agenda não é excluída.
ALTER TABLE "captacao_agendas" ADD COLUMN IF NOT EXISTS "campanha_id" INTEGER;
CREATE INDEX IF NOT EXISTS "captacao_agendas_campanha_id_idx" ON "captacao_agendas"("campanha_id");

DO $$ BEGIN
    ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_campanha_id_fkey"
        FOREIGN KEY ("campanha_id") REFERENCES "captacao_campanhas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Auditoria: mesmo conjunto de services/captacaoAudit.ts (AUDIT_ACTIONS), mais as ações de campanha.
ALTER TABLE "captacao_audit_log" DROP CONSTRAINT IF EXISTS "captacao_audit_log_action_check";
ALTER TABLE "captacao_audit_log" ADD CONSTRAINT "captacao_audit_log_action_check"
    CHECK ("action" IN ('LIST_APPOINTMENTS', 'VIEW_APPOINTMENT', 'CANCEL_APPOINTMENT', 'BULK_CANCEL_BY_IP',
                        'SET_ATTENDANCE', 'RESEND_EMAIL', 'ANONYMIZE_APPOINTMENT', 'PERSON_SEARCH', 'SELF_ERASE',
                        'UPDATE_GLOBAL_CONSENT', 'UPDATE_DELIVERY_POLICY',
                        'DONOR_PROFILE_SAVE', 'DONOR_PROFILE_PREFILL', 'DONOR_PROFILE_ERASE',
                        'CREATE_CAMPAIGN', 'UPDATE_CAMPAIGN', 'DELETE_CAMPAIGN', 'SET_CAMPAIGN_STATUS',
                        'GENERATE_CAMPAIGN_AGENDA'));
