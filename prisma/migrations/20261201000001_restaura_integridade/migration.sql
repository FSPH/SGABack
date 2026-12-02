-- Restaura as garantias de banco que o schema.prisma não expressa (CHECKs, funções, triggers) e os índices
-- parciais/dados de referência que um banco criado por `prisma db push` não tem. IDEMPOTENTE: roda em banco
-- novo (depois do 0_baseline) e em banco legado (baseline marcado como aplicado) sem falhar.
--   * funções: CREATE OR REPLACE com search_path fixo (SECURITY INVOKER, sem SECURITY DEFINER);
--   * CHECKs: DROP IF EXISTS + ADD ... NOT VALID (vale para linhas novas já) e tenta VALIDATE; dado antigo que
--     viole só gera WARNING (não derruba o deploy) e a constraint fica NOT VALID até a limpeza;
--   * triggers: DROP IF EXISTS + CREATE (corrige trigger homônimo adulterado, desabilitado ou em outra tabela);
--   * índices parciais: criados se ausentes; duplicata existente vira WARNING (a prontidão do boot e o
--     npm run db:verify acusam o que ficar faltando);
--   * dados de referência: ON CONFLICT DO NOTHING.
-- Tudo numa transação (falha => nada muda; resolver com prisma migrate resolve --rolled-back e subir de novo).
-- Gerado a partir do catálogo de um banco com TODAS as migrations de prisma/migrations_archive aplicadas.

BEGIN;
-- Não espera indefinidamente por lock (ex.: sessão idle in transaction): falha e a transação volta inteira.
SET LOCAL lock_timeout = '15s';

-- ─── Funções ───────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.captacao_consent_versions_immutable()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO pg_catalog, public, pg_temp
AS $function$
BEGIN
    RAISE EXCEPTION 'captacao_consent_versions é imutável';
END;
$function$;

CREATE OR REPLACE FUNCTION public.captacao_regras_fill_interval()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO pg_catalog, public, pg_temp
AS $function$
BEGIN
    IF NEW."slot_interval_minutes" IS NULL THEN
        SELECT "slot_interval_minutes" INTO NEW."slot_interval_minutes"
          FROM "captacao_agendas" WHERE "id" = NEW."agenda_id";
    END IF;
    RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.captacao_global_consent_versions_immutable()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO pg_catalog, public, pg_temp
AS $function$
BEGIN
    RAISE EXCEPTION 'captacao_global_consent_versions é imutável (% bloqueado)', TG_OP;
END;
$function$;

CREATE OR REPLACE FUNCTION public.captacao_global_consent_versions_no_truncate()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO pg_catalog, public, pg_temp
AS $function$
BEGIN
    RAISE EXCEPTION 'captacao_global_consent_versions é imutável (TRUNCATE bloqueado)';
END;
$function$;

CREATE OR REPLACE FUNCTION public.captacao_global_consent_versions_check_insert()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO pg_catalog, public, pg_temp
AS $function$
DECLARE
    head_version TEXT;
    head_n NUMERIC := 0;
BEGIN
    IF NEW."version" !~ '^G-[1-9][0-9]*$' THEN
        RAISE EXCEPTION 'versão global inválida (esperado G-<n> canônico)';
    END IF;

    IF EXISTS (SELECT 1 FROM "captacao_global_consent_versions" v
               WHERE v."kind" = NEW."kind" AND v."version" = NEW."version") THEN
        RAISE EXCEPTION 'a versão % do tipo % já existe (imutável)', NEW."version", NEW."kind";
    END IF;

    SELECT h."current_version" INTO head_version FROM "captacao_global_consent_head" h WHERE h."id" = 1;
    IF head_version IS NOT NULL THEN
        IF head_version !~ '^G-[1-9][0-9]*$' THEN
            RAISE EXCEPTION 'ponteiro do consentimento global com versão inválida';
        END IF;
        head_n := substring(head_version FROM 3)::NUMERIC;
    END IF;

    IF substring(NEW."version" FROM 3)::NUMERIC <> head_n + 1 THEN
        RAISE EXCEPTION 'só é permitido inserir a versão G-% (vigente: %)', head_n + 1, coalesce(head_version, 'vazio');
    END IF;
    RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.captacao_global_consent_head_check_update()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO pg_catalog, public, pg_temp
AS $function$
BEGIN
    IF NEW."current_version" IS NULL OR NEW."current_version" !~ '^G-[1-9][0-9]*$' THEN
        RAISE EXCEPTION 'o ponteiro do consentimento global não pode voltar a vazio nem receber versão inválida';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM "captacao_global_consent_versions" v WHERE v."version" = NEW."current_version") THEN
        RAISE EXCEPTION 'a versão % não existe em captacao_global_consent_versions', NEW."current_version";
    END IF;
    IF OLD."current_version" IS NOT NULL
       AND substring(NEW."current_version" FROM 3)::NUMERIC <= substring(OLD."current_version" FROM 3)::NUMERIC THEN
        RAISE EXCEPTION 'o ponteiro só avança (% -> % recusado)', OLD."current_version", NEW."current_version";
    END IF;
    RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.captacao_global_consent_head_no_delete()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO pg_catalog, public, pg_temp
AS $function$
BEGIN
    RAISE EXCEPTION 'captacao_global_consent_head não aceita % (ponteiro permanente)', TG_OP;
END;
$function$;

CREATE OR REPLACE FUNCTION public.captacao_urls_all_https(urls text[])
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO pg_catalog, public, pg_temp
AS $function$ SELECT NOT EXISTS (SELECT 1 FROM unnest(urls) AS u WHERE u IS NULL OR u NOT LIKE 'https://%' OR char_length(u) > 500) $function$;

-- ─── CHECKs ────────────────────────────────────────────────────────────────
ALTER TABLE "captacao_agenda_regras" DROP CONSTRAINT IF EXISTS "captacao_agenda_regras_kind_check";
ALTER TABLE "captacao_agenda_regras" ADD CONSTRAINT "captacao_agenda_regras_kind_check" CHECK ((((kind = 'WEEKLY'::text) AND ((weekday >= 0) AND (weekday <= 6)) AND (date IS NULL)) OR ((kind = 'DATE'::text) AND (date IS NOT NULL) AND (weekday IS NULL)))) NOT VALID;
ALTER TABLE "captacao_agenda_regras" DROP CONSTRAINT IF EXISTS "captacao_agenda_regras_override_check";
ALTER TABLE "captacao_agenda_regras" ADD CONSTRAINT "captacao_agenda_regras_override_check" CHECK ((((slot_interval_minutes IS NULL) OR ((slot_interval_minutes >= 5) AND (slot_interval_minutes <= 720))) AND ((slot_capacity IS NULL) OR (slot_capacity >= 1)) AND ((daily_capacity IS NULL) OR (daily_capacity >= 1)))) NOT VALID;
ALTER TABLE "captacao_agenda_regras" DROP CONSTRAINT IF EXISTS "captacao_agenda_regras_time_check";
ALTER TABLE "captacao_agenda_regras" ADD CONSTRAINT "captacao_agenda_regras_time_check" CHECK (((start_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'::text) AND (end_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'::text) AND (start_time < end_time))) NOT VALID;
ALTER TABLE "captacao_agendamentos" DROP CONSTRAINT IF EXISTS "captacao_agendamentos_consent_source_check";
ALTER TABLE "captacao_agendamentos" ADD CONSTRAINT "captacao_agendamentos_consent_source_check" CHECK ((((consent_source = 'AGENDA'::text) AND (consent_global_version_id IS NULL)) OR ((consent_source = 'GLOBAL'::text) AND (consent_global_version_id IS NOT NULL) AND (consent_notice_sha256 IS NOT NULL)))) NOT VALID;
ALTER TABLE "captacao_agendamentos" DROP CONSTRAINT IF EXISTS "captacao_agendamentos_pending_expiry_check";
ALTER TABLE "captacao_agendamentos" ADD CONSTRAINT "captacao_agendamentos_pending_expiry_check" CHECK (((status <> 'PENDENTE_CONFIRMACAO'::text) OR (confirm_expires_at IS NOT NULL))) NOT VALID;
ALTER TABLE "captacao_agendamentos" DROP CONSTRAINT IF EXISTS "captacao_agendamentos_status_check";
ALTER TABLE "captacao_agendamentos" ADD CONSTRAINT "captacao_agendamentos_status_check" CHECK ((status = ANY (ARRAY['PENDENTE_CONFIRMACAO'::text, 'AGENDADO'::text, 'CANCELADO'::text, 'COMPARECEU'::text, 'FALTOU'::text, 'EXPIRADO'::text]))) NOT VALID;
ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_age_check";
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_age_check" CHECK ((((min_age IS NULL) OR ((min_age >= 0) AND (min_age <= 120))) AND ((max_age IS NULL) OR ((max_age >= 0) AND (max_age <= 120))) AND ((min_age IS NULL) OR (max_age IS NULL) OR (min_age <= max_age)))) NOT VALID;
ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_capacity_check";
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_capacity_check" CHECK ((((slot_interval_minutes >= 5) AND (slot_interval_minutes <= 720)) AND (slot_capacity >= 1) AND ((daily_capacity IS NULL) OR (daily_capacity >= 1)) AND (min_advance_minutes >= 0) AND ((max_advance_days >= 1) AND (max_advance_days <= 365)))) NOT VALID;
ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_confirm_request_body_len_check";
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_confirm_request_body_len_check" CHECK (((confirm_request_body IS NULL) OR (char_length(confirm_request_body) <= 1000))) NOT VALID;
ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_confirm_request_subject_len_check";
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_confirm_request_subject_len_check" CHECK (((confirm_request_subject IS NULL) OR (char_length(confirm_request_subject) <= 150))) NOT VALID;
ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_confirmation_mode_check";
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_confirmation_mode_check" CHECK ((confirmation_mode = ANY (ARRAY['EMAIL_CONFIRM'::text, 'NOTIFY_ONLY'::text]))) NOT VALID;
ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_confirmed_body_len_check";
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_confirmed_body_len_check" CHECK (((confirmed_body IS NULL) OR (char_length(confirmed_body) <= 5000))) NOT VALID;
ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_confirmed_subject_len_check";
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_confirmed_subject_len_check" CHECK (((confirmed_subject IS NULL) OR (char_length(confirmed_subject) <= 150))) NOT VALID;
ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_delivery_policy_check";
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_delivery_policy_check" CHECK (((confirmation_mode <> 'EMAIL_CONFIRM'::text) OR (donor_email_mode = 'REQUIRED'::text))) NOT VALID;
ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_donor_email_mode_check";
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_donor_email_mode_check" CHECK ((donor_email_mode = ANY (ARRAY['REQUIRED'::text, 'OPTIONAL'::text, 'OFF'::text]))) NOT VALID;
ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_slug_check";
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_slug_check" CHECK (((slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'::text) AND (length(slug) <= 80))) NOT VALID;
ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_status_check";
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_status_check" CHECK ((status = ANY (ARRAY['DRAFT'::text, 'ACTIVE'::text, 'INACTIVE'::text]))) NOT VALID;
ALTER TABLE "captacao_audit_log" DROP CONSTRAINT IF EXISTS "captacao_audit_log_action_check";
ALTER TABLE "captacao_audit_log" ADD CONSTRAINT "captacao_audit_log_action_check" CHECK ((action = ANY (ARRAY['LIST_APPOINTMENTS'::text, 'VIEW_APPOINTMENT'::text, 'CANCEL_APPOINTMENT'::text, 'BULK_CANCEL_BY_IP'::text, 'SET_ATTENDANCE'::text, 'RESEND_EMAIL'::text, 'ANONYMIZE_APPOINTMENT'::text, 'PERSON_SEARCH'::text, 'SELF_ERASE'::text, 'UPDATE_GLOBAL_CONSENT'::text, 'UPDATE_DELIVERY_POLICY'::text, 'DONOR_PROFILE_SAVE'::text, 'DONOR_PROFILE_PREFILL'::text, 'DONOR_PROFILE_ERASE'::text, 'CREATE_CAMPAIGN'::text, 'UPDATE_CAMPAIGN'::text, 'DELETE_CAMPAIGN'::text, 'SET_CAMPAIGN_STATUS'::text, 'GENERATE_CAMPAIGN_AGENDA'::text, 'CREATE_PARTNER'::text, 'UPDATE_PARTNER'::text, 'SET_PARTNER_ACTIVE'::text, 'DELETE_PARTNER'::text, 'LINK_CAMPAIGN_AGENDA'::text, 'UNLINK_CAMPAIGN_AGENDA'::text]))) NOT VALID;
ALTER TABLE "captacao_bloqueios" DROP CONSTRAINT IF EXISTS "captacao_bloqueios_time_check";
ALTER TABLE "captacao_bloqueios" ADD CONSTRAINT "captacao_bloqueios_time_check" CHECK ((((start_time IS NULL) AND (end_time IS NULL)) OR ((start_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'::text) AND (end_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'::text) AND (start_time < end_time)))) NOT VALID;
ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_action_type_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_action_type_check" CHECK ((action_type = ANY (ARRAY['COLETA_EXTERNA_MOVEL'::text, 'MUTIRAO'::text, 'CAMPANHA_ONLINE'::text, 'FIXA_NO_HEMOCENTRO'::text, 'ESTOQUE_CRITICO'::text, 'DATA_COMEMORATIVA'::text, 'OUTRO'::text]))) NOT VALID;
ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_age_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_age_check" CHECK ((((min_age IS NULL) OR ((min_age >= 0) AND (min_age <= 120))) AND ((max_age IS NULL) OR ((max_age >= 0) AND (max_age <= 120))) AND ((min_age IS NULL) OR (max_age IS NULL) OR (min_age <= max_age)))) NOT VALID;
ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_audience_kind_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_audience_kind_check" CHECK ((audience_kind = ANY (ARRAY['ABERTO'::text, 'FECHADO_PARCEIRO'::text]))) NOT VALID;
ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_blood_types_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_blood_types_check" CHECK ((priority_blood_types <@ ARRAY['A+'::text, 'A-'::text, 'B+'::text, 'B-'::text, 'AB+'::text, 'AB-'::text, 'O+'::text, 'O-'::text])) NOT VALID;
ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_booking_window_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_booking_window_check" CHECK (((booking_opens_at IS NULL) OR (booking_closes_at IS NULL) OR (booking_closes_at > booking_opens_at))) NOT VALID;
ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_budget_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_budget_check" CHECK ((((budget_planned IS NULL) OR (budget_planned >= (0)::numeric)) AND ((budget_actual IS NULL) OR (budget_actual >= (0)::numeric)))) NOT VALID;
ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_goal_by_blood_type_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_goal_by_blood_type_check" CHECK (((goal_by_blood_type IS NULL) OR (jsonb_typeof(goal_by_blood_type) = 'object'::text))) NOT VALID;
ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_goals_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_goals_check" CHECK (((goal_donors > 0) AND (goal_donors <= 1000000) AND ((goal_bags IS NULL) OR ((goal_bags > 0) AND (goal_bags <= 1000000))) AND ((goal_appointments IS NULL) OR ((goal_appointments > 0) AND (goal_appointments <= 1000000))) AND ((goal_first_time_pct IS NULL) OR ((goal_first_time_pct >= 0) AND (goal_first_time_pct <= 100))))) NOT VALID;
ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_len_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_len_check" CHECK ((((char_length(name) >= 2) AND (char_length(name) <= 150)) AND ((char_length(slug) >= 2) AND (char_length(slug) <= 80)) AND ((char_length(campaign_code) >= 3) AND (char_length(campaign_code) <= 20)) AND (char_length(timezone) <= 64) AND ((description IS NULL) OR (char_length(description) <= 2000)) AND ((public_text IS NULL) OR (char_length(public_text) <= 5000)) AND ((location_notes IS NULL) OR (char_length(location_notes) <= 1000)) AND ((pre_donation_guidance IS NULL) OR (char_length(pre_donation_guidance) <= 3000)) AND ((internal_notes IS NULL) OR (char_length(internal_notes) <= 5000)) AND ((address_line IS NULL) OR (char_length(address_line) <= 200)) AND ((address_number IS NULL) OR (char_length(address_number) <= 20)) AND ((address_complement IS NULL) OR (char_length(address_complement) <= 100)) AND ((district IS NULL) OR (char_length(district) <= 100)) AND ((city IS NULL) OR (char_length(city) <= 100)) AND ((state IS NULL) OR (char_length(state) = 2)) AND ((zip IS NULL) OR (char_length(zip) = 8)) AND ((utm_source IS NULL) OR (char_length(utm_source) <= 100)) AND ((utm_medium IS NULL) OR (char_length(utm_medium) <= 100)) AND ((utm_campaign IS NULL) OR (char_length(utm_campaign) <= 100)) AND (cardinality(material_urls) <= 20))) NOT VALID;
ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_location_type_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_location_type_check" CHECK ((location_type = ANY (ARRAY['UNIDADE_FIXA'::text, 'UNIDADE_MOVEL'::text, 'PARCEIRO'::text]))) NOT VALID;
ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_material_urls_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_material_urls_check" CHECK (((material_urls IS NULL) OR captacao_urls_all_https(material_urls))) NOT VALID;
ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_min_weight_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_min_weight_check" CHECK (((min_weight_kg IS NULL) OR ((min_weight_kg > 0) AND (min_weight_kg <= 300)))) NOT VALID;
ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_period_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_period_check" CHECK ((ends_on >= starts_on)) NOT VALID;
ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_required_fields_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_required_fields_check" CHECK (((required_fields IS NULL) OR (jsonb_typeof(required_fields) = 'object'::text))) NOT VALID;
ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_status_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_status_check" CHECK ((status = ANY (ARRAY['DRAFT'::text, 'ACTIVE'::text, 'PAUSED'::text, 'ENDED'::text, 'CANCELLED'::text]))) NOT VALID;
ALTER TABLE "captacao_consent_versions" DROP CONSTRAINT IF EXISTS "captacao_consent_versions_kind_check";
ALTER TABLE "captacao_consent_versions" ADD CONSTRAINT "captacao_consent_versions_kind_check" CHECK ((kind = ANY (ARRAY['PRIVACY'::text, 'HEALTH'::text, 'GUARDIAN'::text]))) NOT VALID;
ALTER TABLE "captacao_consent_versions" DROP CONSTRAINT IF EXISTS "captacao_consent_versions_sha_check";
ALTER TABLE "captacao_consent_versions" ADD CONSTRAINT "captacao_consent_versions_sha_check" CHECK (((notice_sha256 ~ '^[a-f0-9]{64}$'::text) AND (length(TRIM(BOTH FROM notice_text)) > 0))) NOT VALID;
ALTER TABLE "captacao_doador_codigos" DROP CONSTRAINT IF EXISTS "captacao_doador_codigos_check";
ALTER TABLE "captacao_doador_codigos" ADD CONSTRAINT "captacao_doador_codigos_check" CHECK (((purpose = ANY (ARRAY['PREFILL'::text, 'ERASE'::text])) AND (attempts >= 0))) NOT VALID;
ALTER TABLE "captacao_email_outbox" DROP CONSTRAINT IF EXISTS "captacao_email_outbox_kind_status_check";
ALTER TABLE "captacao_email_outbox" ADD CONSTRAINT "captacao_email_outbox_kind_status_check" CHECK (((kind = ANY (ARRAY['CONFIRMATION_REQUEST'::text, 'CONFIRMATION'::text, 'CANCELLATION'::text, 'DUPLICATE_ATTEMPT'::text, 'DONOR_RECOVERY_CODE'::text])) AND (status = ANY (ARRAY['PENDING'::text, 'SENDING'::text, 'SENT'::text, 'FAILED'::text, 'SKIPPED'::text])) AND (attempts >= 0))) NOT VALID;
ALTER TABLE "captacao_global_consent_head" DROP CONSTRAINT IF EXISTS "captacao_global_consent_head_single_row_check";
ALTER TABLE "captacao_global_consent_head" ADD CONSTRAINT "captacao_global_consent_head_single_row_check" CHECK ((id = 1)) NOT VALID;
ALTER TABLE "captacao_global_consent_versions" DROP CONSTRAINT IF EXISTS "captacao_global_consent_versions_kind_check";
ALTER TABLE "captacao_global_consent_versions" ADD CONSTRAINT "captacao_global_consent_versions_kind_check" CHECK ((kind = ANY (ARRAY['PRIVACY'::text, 'HEALTH'::text, 'GUARDIAN'::text]))) NOT VALID;
ALTER TABLE "captacao_global_consent_versions" DROP CONSTRAINT IF EXISTS "captacao_global_consent_versions_sha_check";
ALTER TABLE "captacao_global_consent_versions" ADD CONSTRAINT "captacao_global_consent_versions_sha_check" CHECK (((notice_sha256 ~ '^[a-f0-9]{64}$'::text) AND (length(TRIM(BOTH FROM notice_text)) > 0) AND (char_length(notice_text) <= 20000) AND (version ~ '^G-[0-9]+$'::text))) NOT VALID;
ALTER TABLE "captacao_parceiros" DROP CONSTRAINT IF EXISTS "captacao_parceiros_len_check";
ALTER TABLE "captacao_parceiros" ADD CONSTRAINT "captacao_parceiros_len_check" CHECK ((((char_length(name) >= 2) AND (char_length(name) <= 120)) AND ((char_length(name_key) >= 1) AND (char_length(name_key) <= 120)) AND ((cnpj IS NULL) OR (cnpj ~ '^[0-9]{14}$'::text)) AND ((logo_url IS NULL) OR ((char_length(logo_url) <= 500) AND (logo_url ~~ 'https://%'::text))) AND ((coordinator_name IS NULL) OR ((char_length(coordinator_name) >= 2) AND (char_length(coordinator_name) <= 120))) AND ((coordinator_email IS NULL) OR (char_length(coordinator_email) <= 254)) AND ((coordinator_phone IS NULL) OR (char_length(coordinator_phone) <= 30)) AND ((address_line IS NULL) OR (char_length(address_line) <= 200)) AND ((address_number IS NULL) OR (char_length(address_number) <= 20)) AND ((address_complement IS NULL) OR (char_length(address_complement) <= 100)) AND ((district IS NULL) OR (char_length(district) <= 100)) AND ((city IS NULL) OR (char_length(city) <= 100)) AND ((state IS NULL) OR (char_length(state) = 2)) AND ((zip IS NULL) OR (char_length(zip) = 8)))) NOT VALID;
ALTER TABLE "captacao_perguntas" DROP CONSTRAINT IF EXISTS "captacao_perguntas_type_check";
ALTER TABLE "captacao_perguntas" ADD CONSTRAINT "captacao_perguntas_type_check" CHECK ((type = ANY (ARRAY['BOOLEAN'::text, 'SINGLE_CHOICE'::text, 'MULTI_CHOICE'::text, 'NUMBER'::text, 'TEXT'::text]))) NOT VALID;
ALTER TABLE "captacao_questionarios" DROP CONSTRAINT IF EXISTS "captacao_questionarios_status_check";
ALTER TABLE "captacao_questionarios" ADD CONSTRAINT "captacao_questionarios_status_check" CHECK (((status = ANY (ARRAY['DRAFT'::text, 'PUBLISHED'::text, 'ARCHIVED'::text])) AND (version >= 1))) NOT VALID;
ALTER TABLE "captacao_regras_inelegibilidade" DROP CONSTRAINT IF EXISTS "captacao_regras_inelegibilidade_operator_check";
ALTER TABLE "captacao_regras_inelegibilidade" ADD CONSTRAINT "captacao_regras_inelegibilidade_operator_check" CHECK ((operator = ANY (ARRAY['EQ'::text, 'NEQ'::text, 'IN'::text, 'GT'::text, 'GTE'::text, 'LT'::text, 'LTE'::text]))) NOT VALID;

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT conrelid::regclass::text AS tbl, conname FROM pg_constraint
            WHERE contype = 'c' AND NOT convalidated AND connamespace = 'public'::regnamespace
              AND conname IN ('captacao_agenda_regras_kind_check', 'captacao_agenda_regras_override_check', 'captacao_agenda_regras_time_check', 'captacao_agendamentos_consent_source_check', 'captacao_agendamentos_pending_expiry_check', 'captacao_agendamentos_status_check', 'captacao_agendas_age_check', 'captacao_agendas_capacity_check', 'captacao_agendas_confirm_request_body_len_check', 'captacao_agendas_confirm_request_subject_len_check', 'captacao_agendas_confirmation_mode_check', 'captacao_agendas_confirmed_body_len_check', 'captacao_agendas_confirmed_subject_len_check', 'captacao_agendas_delivery_policy_check', 'captacao_agendas_donor_email_mode_check', 'captacao_agendas_slug_check', 'captacao_agendas_status_check', 'captacao_audit_log_action_check', 'captacao_bloqueios_time_check', 'captacao_campanhas_action_type_check', 'captacao_campanhas_age_check', 'captacao_campanhas_audience_kind_check', 'captacao_campanhas_blood_types_check', 'captacao_campanhas_booking_window_check', 'captacao_campanhas_budget_check', 'captacao_campanhas_goal_by_blood_type_check', 'captacao_campanhas_goals_check', 'captacao_campanhas_len_check', 'captacao_campanhas_location_type_check', 'captacao_campanhas_material_urls_check', 'captacao_campanhas_min_weight_check', 'captacao_campanhas_period_check', 'captacao_campanhas_required_fields_check', 'captacao_campanhas_status_check', 'captacao_consent_versions_kind_check', 'captacao_consent_versions_sha_check', 'captacao_doador_codigos_check', 'captacao_email_outbox_kind_status_check', 'captacao_global_consent_head_single_row_check', 'captacao_global_consent_versions_kind_check', 'captacao_global_consent_versions_sha_check', 'captacao_parceiros_len_check', 'captacao_perguntas_type_check', 'captacao_questionarios_status_check', 'captacao_regras_inelegibilidade_operator_check')
  LOOP
    BEGIN
      EXECUTE format('ALTER TABLE %s VALIDATE CONSTRAINT %I', r.tbl, r.conname);
    EXCEPTION WHEN check_violation THEN
      RAISE WARNING 'CHECK % em % ficou NOT VALID: há linhas antigas que a violam', r.conname, r.tbl;
    END;
  END LOOP;
END $$;

-- ─── Triggers ──────────────────────────────────────────────────────────────
DROP TRIGGER IF EXISTS captacao_consent_versions_no_update ON public.captacao_consent_versions;
CREATE TRIGGER captacao_consent_versions_no_update BEFORE UPDATE ON public.captacao_consent_versions FOR EACH ROW EXECUTE FUNCTION captacao_consent_versions_immutable();

DROP TRIGGER IF EXISTS captacao_regras_fill_interval ON public.captacao_agenda_regras;
CREATE TRIGGER captacao_regras_fill_interval BEFORE INSERT OR UPDATE ON public.captacao_agenda_regras FOR EACH ROW EXECUTE FUNCTION captacao_regras_fill_interval();

DROP TRIGGER IF EXISTS captacao_global_consent_versions_immutable ON public.captacao_global_consent_versions;
CREATE TRIGGER captacao_global_consent_versions_immutable BEFORE DELETE OR UPDATE ON public.captacao_global_consent_versions FOR EACH ROW EXECUTE FUNCTION captacao_global_consent_versions_immutable();

DROP TRIGGER IF EXISTS captacao_global_consent_versions_no_truncate ON public.captacao_global_consent_versions;
CREATE TRIGGER captacao_global_consent_versions_no_truncate BEFORE TRUNCATE ON public.captacao_global_consent_versions FOR EACH STATEMENT EXECUTE FUNCTION captacao_global_consent_versions_no_truncate();

DROP TRIGGER IF EXISTS captacao_global_consent_versions_check_insert ON public.captacao_global_consent_versions;
CREATE TRIGGER captacao_global_consent_versions_check_insert BEFORE INSERT ON public.captacao_global_consent_versions FOR EACH ROW EXECUTE FUNCTION captacao_global_consent_versions_check_insert();

DROP TRIGGER IF EXISTS captacao_global_consent_head_check_update ON public.captacao_global_consent_head;
CREATE TRIGGER captacao_global_consent_head_check_update BEFORE UPDATE ON public.captacao_global_consent_head FOR EACH ROW EXECUTE FUNCTION captacao_global_consent_head_check_update();

DROP TRIGGER IF EXISTS captacao_global_consent_head_no_delete ON public.captacao_global_consent_head;
CREATE TRIGGER captacao_global_consent_head_no_delete BEFORE DELETE ON public.captacao_global_consent_head FOR EACH ROW EXECUTE FUNCTION captacao_global_consent_head_no_delete();

DROP TRIGGER IF EXISTS captacao_global_consent_head_no_truncate ON public.captacao_global_consent_head;
CREATE TRIGGER captacao_global_consent_head_no_truncate BEFORE TRUNCATE ON public.captacao_global_consent_head FOR EACH STATEMENT EXECUTE FUNCTION captacao_global_consent_head_no_delete();

-- ─── Índices parciais (também no schema.prisma; em banco legado podem faltar) ──────────
DO $$ BEGIN
  CREATE UNIQUE INDEX IF NOT EXISTS captacao_questionarios_one_draft_key ON public.captacao_questionarios USING btree (agenda_id) WHERE (status = 'DRAFT'::text);
EXCEPTION WHEN unique_violation THEN
  RAISE WARNING 'índice % não criado: há duplicatas (rode npm run db:diagnostico)', 'captacao_questionarios_one_draft_key';
END $$;

DO $$ BEGIN
  CREATE UNIQUE INDEX IF NOT EXISTS captacao_questionarios_one_published_key ON public.captacao_questionarios USING btree (agenda_id) WHERE (status = 'PUBLISHED'::text);
EXCEPTION WHEN unique_violation THEN
  RAISE WARNING 'índice % não criado: há duplicatas (rode npm run db:diagnostico)', 'captacao_questionarios_one_published_key';
END $$;

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS captacao_agendamentos_retention_idx ON public.captacao_agendamentos USING btree (slot_start) WHERE (anonymized_at IS NULL);
EXCEPTION WHEN unique_violation THEN
  RAISE WARNING 'índice % não criado: há duplicatas (rode npm run db:diagnostico)', 'captacao_agendamentos_retention_idx';
END $$;

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS captacao_email_outbox_sent_at_idx ON public.captacao_email_outbox USING btree (sent_at) WHERE (status = 'SENT'::text);
EXCEPTION WHEN unique_violation THEN
  RAISE WARNING 'índice % não criado: há duplicatas (rode npm run db:diagnostico)', 'captacao_email_outbox_sent_at_idx';
END $$;

DO $$ BEGIN
  CREATE UNIQUE INDEX IF NOT EXISTS captacao_agendamentos_person_day_active_key ON public.captacao_agendamentos USING btree (agenda_id, person_key, slot_date) WHERE (status = ANY (ARRAY['AGENDADO'::text, 'PENDENTE_CONFIRMACAO'::text]));
EXCEPTION WHEN unique_violation THEN
  RAISE WARNING 'índice % não criado: há duplicatas (rode npm run db:diagnostico)', 'captacao_agendamentos_person_day_active_key';
END $$;

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS captacao_agendamentos_pending_expiry_idx ON public.captacao_agendamentos USING btree (confirm_expires_at) WHERE (status = 'PENDENTE_CONFIRMACAO'::text);
EXCEPTION WHEN unique_violation THEN
  RAISE WARNING 'índice % não criado: há duplicatas (rode npm run db:diagnostico)', 'captacao_agendamentos_pending_expiry_idx';
END $$;

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS captacao_email_outbox_pending_created_at_idx ON public.captacao_email_outbox USING btree (created_at) WHERE (status = 'PENDING'::text);
EXCEPTION WHEN unique_violation THEN
  RAISE WARNING 'índice % não criado: há duplicatas (rode npm run db:diagnostico)', 'captacao_email_outbox_pending_created_at_idx';
END $$;

DO $$ BEGIN
  CREATE UNIQUE INDEX IF NOT EXISTS captacao_agendamentos_ticket_id_key ON public.captacao_agendamentos USING btree (ticket_id) WHERE (ticket_id IS NOT NULL);
EXCEPTION WHEN unique_violation THEN
  RAISE WARNING 'índice % não criado: há duplicatas (rode npm run db:diagnostico)', 'captacao_agendamentos_ticket_id_key';
END $$;

-- ─── Dados de referência ───────────────────────────────────────────────────
-- Ponteiro do consentimento global (linha única id = 1).
INSERT INTO "captacao_global_consent_head" ("id") VALUES (1) ON CONFLICT DO NOTHING;
-- Prioridade das senhas geradas no check-in da captação.
INSERT INTO "priority_types" ("name", "description", "emoji", "code", "is_active", "display_order", "createdAt", "updatedAt")
VALUES ('Agendado', 'Doador com agendamento (check-in da captação)', '📅', 'scheduled', TRUE, 100, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("code") DO NOTHING;

COMMIT;
