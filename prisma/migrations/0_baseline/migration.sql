-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateTable
CREATE TABLE "units" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "cnpj" TEXT,
    "address" TEXT,
    "phone" TEXT,
    "description" TEXT,
    "logo_url" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "units_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "totems" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "unit_id" INTEGER NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "totems_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "services" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "color" TEXT,
    "sla_minutes" INTEGER,
    "priority_criteria" TEXT,
    "unit_id" INTEGER,
    "allow_normal" BOOLEAN NOT NULL DEFAULT true,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "services_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rooms" (
    "id" SERIAL NOT NULL,
    "unit_id" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "room_type" TEXT NOT NULL,
    "max_capacity" INTEGER NOT NULL DEFAULT 1,
    "max_operators" INTEGER,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "can_finalize" BOOLEAN NOT NULL DEFAULT false,
    "priority_alternation_count" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "rooms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "room_occupancies" (
    "id" SERIAL NOT NULL,
    "room_id" INTEGER NOT NULL,
    "operator_id" INTEGER NOT NULL,
    "operator_name" TEXT,
    "claimed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "idle" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "room_occupancies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "room_cancel_reasons" (
    "id" SERIAL NOT NULL,
    "room_id" INTEGER NOT NULL,
    "label" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "room_cancel_reasons_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tickets" (
    "id" SERIAL NOT NULL,
    "ticket_number" TEXT NOT NULL,
    "service_id" INTEGER NOT NULL,
    "unit_id" INTEGER NOT NULL,
    "is_priority" BOOLEAN NOT NULL DEFAULT false,
    "priority_type" TEXT,
    "status" TEXT NOT NULL DEFAULT 'waiting',
    "called_at" TIMESTAMP(3),
    "started_at" TIMESTAMP(3),
    "paused_at" TIMESTAMP(3),
    "finished_at" TIMESTAMP(3),
    "room_id" INTEGER,
    "operator_id" INTEGER,
    "notes" TEXT,
    "rating" INTEGER,
    "called_rooms" TEXT DEFAULT '',
    "workflow_id" INTEGER,
    "current_step" INTEGER DEFAULT 1,
    "workflow_completed" BOOLEAN NOT NULL DEFAULT false,
    "totem_id" INTEGER,
    "customer_name" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tickets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ticket_events" (
    "id" BIGSERIAL NOT NULL,
    "ticket_id" INTEGER NOT NULL,
    "event_type" TEXT NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "room_id" INTEGER,
    "operator_id" INTEGER,
    "from_status" TEXT,
    "to_status" TEXT,
    "step" INTEGER,
    "reason" TEXT,

    CONSTRAINT "ticket_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workflows" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "service_id" INTEGER,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "workflows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workflow_steps" (
    "id" SERIAL NOT NULL,
    "workflow_id" INTEGER NOT NULL,
    "service_id" INTEGER NOT NULL,
    "step_order" INTEGER NOT NULL,
    "name" TEXT,
    "is_optional" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "workflow_steps_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workflow_step_rooms" (
    "id" SERIAL NOT NULL,
    "workflow_step_id" INTEGER NOT NULL,
    "room_id" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workflow_step_rooms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "display_settings" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL DEFAULT 'Painel',
    "service_id" INTEGER,
    "logo_url" TEXT,
    "media_type" TEXT NOT NULL DEFAULT 'youtube',
    "media_url" TEXT,
    "video_playlist" TEXT,
    "youtube_loop" BOOLEAN NOT NULL DEFAULT true,
    "play_media_audio" BOOLEAN NOT NULL DEFAULT false,
    "priority_text_1" TEXT NOT NULL DEFAULT 'Pessoas idosas (60 anos ou mais)',
    "priority_text_2" TEXT NOT NULL DEFAULT 'Gestantes e lactantes',
    "priority_text_3" TEXT NOT NULL DEFAULT 'Pessoas com deficiência',
    "priority_text_4" TEXT NOT NULL DEFAULT 'Pessoas com crianças de colo',
    "priority_emoji_1" TEXT NOT NULL DEFAULT '👴',
    "priority_emoji_2" TEXT NOT NULL DEFAULT '🤰',
    "priority_emoji_3" TEXT NOT NULL DEFAULT '♿',
    "priority_emoji_4" TEXT NOT NULL DEFAULT '👶',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "display_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "display_panel_services" (
    "id" SERIAL NOT NULL,
    "panel_id" INTEGER NOT NULL,
    "service_id" INTEGER NOT NULL,

    CONSTRAINT "display_panel_services_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "display_panel_rooms" (
    "id" SERIAL NOT NULL,
    "panel_id" INTEGER NOT NULL,
    "room_id" INTEGER NOT NULL,

    CONSTRAINT "display_panel_rooms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "priority_types" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "emoji" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "display_order" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "priority_types_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "service_rooms" (
    "id" SERIAL NOT NULL,
    "service_id" INTEGER NOT NULL,
    "room_id" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "service_rooms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "totem_services" (
    "id" SERIAL NOT NULL,
    "totem_id" INTEGER NOT NULL,
    "service_id" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "totem_services_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "system_settings" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "updated_by" INTEGER,

    CONSTRAINT "system_settings_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "operator_directory" (
    "operator_id" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "operator_directory_pkey" PRIMARY KEY ("operator_id")
);

-- CreateTable
CREATE TABLE "captacao_agendas" (
    "id" SERIAL NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "unit_id" INTEGER NOT NULL,
    "service_id" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "timezone" TEXT NOT NULL DEFAULT 'America/Sao_Paulo',
    "slot_interval_minutes" INTEGER NOT NULL DEFAULT 15,
    "slot_capacity" INTEGER NOT NULL,
    "daily_capacity" INTEGER,
    "min_advance_minutes" INTEGER NOT NULL DEFAULT 0,
    "max_advance_days" INTEGER NOT NULL DEFAULT 30,
    "instructions" TEXT,
    "required_fields" JSONB NOT NULL DEFAULT '{}',
    "privacy_notice" TEXT,
    "consent_version" TEXT NOT NULL DEFAULT 'legacy',
    "published_questionnaire_id" INTEGER,
    "min_age" INTEGER,
    "max_age" INTEGER,
    "accepts_minors" BOOLEAN NOT NULL DEFAULT false,
    "health_consent_text" TEXT,
    "guardian_consent_text" TEXT,
    "donor_email_mode" TEXT NOT NULL DEFAULT 'REQUIRED',
    "confirmation_mode" TEXT NOT NULL DEFAULT 'EMAIL_CONFIRM',
    "confirm_request_subject" TEXT,
    "confirm_request_body" TEXT,
    "confirmed_subject" TEXT,
    "confirmed_body" TEXT,
    "campanha_id" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_agendas_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "captacao_agenda_regras" (
    "id" SERIAL NOT NULL,
    "agenda_id" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "weekday" INTEGER,
    "date" DATE,
    "start_time" TEXT NOT NULL,
    "end_time" TEXT NOT NULL,
    "slot_interval_minutes" INTEGER NOT NULL,
    "slot_capacity" INTEGER,
    "daily_capacity" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_agenda_regras_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "captacao_campanhas" (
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
    "required_fields" JSONB,
    "min_age" INTEGER,
    "max_age" INTEGER,
    "accepts_minors" BOOLEAN NOT NULL DEFAULT false,
    "min_weight_kg" INTEGER,
    "priority_blood_types" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "audience_kind" TEXT NOT NULL DEFAULT 'ABERTO',
    "pre_donation_guidance" TEXT,
    "responsible_user_id" INTEGER,
    "partner_id" INTEGER,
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

-- CreateTable
CREATE TABLE "captacao_parceiros" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "name_key" TEXT NOT NULL,
    "logo_url" TEXT,
    "cnpj" TEXT,
    "coordinator_name" TEXT,
    "coordinator_email" TEXT,
    "coordinator_phone" TEXT,
    "address_line" TEXT,
    "address_number" TEXT,
    "address_complement" TEXT,
    "district" TEXT,
    "city" TEXT,
    "state" TEXT,
    "zip" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_parceiros_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "captacao_bloqueios" (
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

-- CreateTable
CREATE TABLE "captacao_questionarios" (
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

-- CreateTable
CREATE TABLE "captacao_perguntas" (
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

-- CreateTable
CREATE TABLE "captacao_opcoes" (
    "id" SERIAL NOT NULL,
    "pergunta_id" INTEGER NOT NULL,
    "value" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_opcoes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "captacao_regras_inelegibilidade" (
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

-- CreateTable
CREATE TABLE "captacao_agendamentos" (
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
    "consent_source" TEXT NOT NULL DEFAULT 'AGENDA',
    "consent_global_version_id" INTEGER,
    "consent_notice_sha256" TEXT,
    "consent_at" TIMESTAMPTZ(3) NOT NULL,
    "ip_hash" TEXT,
    "confirm_expires_at" TIMESTAMPTZ(3),
    "confirmed_at" TIMESTAMPTZ(3),
    "health_consent_at" TIMESTAMPTZ(3),
    "health_consent_sha256" TEXT,
    "guardian_consent_at" TIMESTAMPTZ(3),
    "guardian_consent_sha256" TEXT,
    "cancelled_at" TIMESTAMPTZ(3),
    "anonymized_at" TIMESTAMPTZ(3),
    "ticket_id" INTEGER,
    "save_profile" BOOLEAN NOT NULL DEFAULT false,
    "profile_consent_sha256" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_agendamentos_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "captacao_consent_versions" (
    "id" SERIAL NOT NULL,
    "agenda_id" INTEGER NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'PRIVACY',
    "version" TEXT NOT NULL,
    "notice_text" TEXT NOT NULL,
    "notice_sha256" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_consent_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "captacao_global_consent_versions" (
    "id" SERIAL NOT NULL,
    "kind" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "notice_text" TEXT NOT NULL,
    "notice_sha256" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by_user_id" INTEGER,

    CONSTRAINT "captacao_global_consent_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "captacao_global_consent_head" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "current_version" TEXT,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_by" INTEGER,

    CONSTRAINT "captacao_global_consent_head_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "captacao_audit_log" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER,
    "action" TEXT NOT NULL,
    "agenda_id" INTEGER,
    "agendamento_id" INTEGER,
    "details" JSONB,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_audit_log_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "captacao_respostas" (
    "id" SERIAL NOT NULL,
    "agendamento_id" INTEGER NOT NULL,
    "pergunta_id" INTEGER NOT NULL,
    "value" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_respostas_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "captacao_email_outbox" (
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

-- CreateTable
CREATE TABLE "captacao_email_quota" (
    "id" SERIAL NOT NULL,
    "recipient_hash" TEXT NOT NULL,
    "ip_hash" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_email_quota_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "captacao_doadores" (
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

-- CreateTable
CREATE TABLE "captacao_doador_codigos" (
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

-- CreateIndex
CREATE INDEX "totems_unit_id_idx" ON "totems"("unit_id");

-- CreateIndex
CREATE INDEX "rooms_unit_id_idx" ON "rooms"("unit_id");

-- CreateIndex
CREATE INDEX "room_occupancies_room_id_idx" ON "room_occupancies"("room_id");

-- CreateIndex
CREATE INDEX "room_occupancies_operator_id_idx" ON "room_occupancies"("operator_id");

-- CreateIndex
CREATE UNIQUE INDEX "room_occupancies_room_id_operator_id_key" ON "room_occupancies"("room_id", "operator_id");

-- CreateIndex
CREATE INDEX "room_cancel_reasons_room_id_idx" ON "room_cancel_reasons"("room_id");

-- CreateIndex
CREATE INDEX "tickets_service_id_idx" ON "tickets"("service_id");

-- CreateIndex
CREATE INDEX "tickets_unit_id_idx" ON "tickets"("unit_id");

-- CreateIndex
CREATE INDEX "tickets_room_id_idx" ON "tickets"("room_id");

-- CreateIndex
CREATE INDEX "tickets_workflow_id_idx" ON "tickets"("workflow_id");

-- CreateIndex
CREATE INDEX "tickets_status_idx" ON "tickets"("status");

-- CreateIndex
CREATE INDEX "tickets_unit_id_createdAt_idx" ON "tickets"("unit_id", "createdAt");

-- CreateIndex
CREATE INDEX "tickets_createdAt_idx" ON "tickets"("createdAt");

-- CreateIndex
CREATE INDEX "tickets_finished_at_idx" ON "tickets"("finished_at");

-- CreateIndex
CREATE INDEX "tickets_called_at_idx" ON "tickets"("called_at");

-- CreateIndex
CREATE INDEX "tickets_operator_id_idx" ON "tickets"("operator_id");

-- CreateIndex
CREATE INDEX "ticket_events_ticket_id_occurred_at_idx" ON "ticket_events"("ticket_id", "occurred_at");

-- CreateIndex
CREATE INDEX "ticket_events_event_type_occurred_at_idx" ON "ticket_events"("event_type", "occurred_at");

-- CreateIndex
CREATE INDEX "workflows_service_id_idx" ON "workflows"("service_id");

-- CreateIndex
CREATE INDEX "workflow_steps_workflow_id_idx" ON "workflow_steps"("workflow_id");

-- CreateIndex
CREATE INDEX "workflow_steps_workflow_id_step_order_idx" ON "workflow_steps"("workflow_id", "step_order");

-- CreateIndex
CREATE INDEX "workflow_step_rooms_workflow_step_id_idx" ON "workflow_step_rooms"("workflow_step_id");

-- CreateIndex
CREATE INDEX "workflow_step_rooms_room_id_idx" ON "workflow_step_rooms"("room_id");

-- CreateIndex
CREATE INDEX "display_settings_service_id_idx" ON "display_settings"("service_id");

-- CreateIndex
CREATE INDEX "display_panel_services_panel_id_idx" ON "display_panel_services"("panel_id");

-- CreateIndex
CREATE INDEX "display_panel_services_service_id_idx" ON "display_panel_services"("service_id");

-- CreateIndex
CREATE INDEX "display_panel_rooms_panel_id_idx" ON "display_panel_rooms"("panel_id");

-- CreateIndex
CREATE INDEX "display_panel_rooms_room_id_idx" ON "display_panel_rooms"("room_id");

-- CreateIndex
CREATE UNIQUE INDEX "priority_types_code_key" ON "priority_types"("code");

-- CreateIndex
CREATE INDEX "service_rooms_service_id_idx" ON "service_rooms"("service_id");

-- CreateIndex
CREATE INDEX "service_rooms_room_id_idx" ON "service_rooms"("room_id");

-- CreateIndex
CREATE INDEX "totem_services_totem_id_idx" ON "totem_services"("totem_id");

-- CreateIndex
CREATE INDEX "totem_services_service_id_idx" ON "totem_services"("service_id");

-- CreateIndex
CREATE UNIQUE INDEX "totem_services_totem_id_service_id_key" ON "totem_services"("totem_id", "service_id");

-- CreateIndex
CREATE UNIQUE INDEX "captacao_agendas_slug_key" ON "captacao_agendas"("slug");

-- CreateIndex
CREATE INDEX "captacao_agendas_status_idx" ON "captacao_agendas"("status");

-- CreateIndex
CREATE INDEX "captacao_agendas_unit_id_idx" ON "captacao_agendas"("unit_id");

-- CreateIndex
CREATE INDEX "captacao_agendas_campanha_id_idx" ON "captacao_agendas"("campanha_id");

-- CreateIndex
CREATE INDEX "captacao_agenda_regras_agenda_id_idx" ON "captacao_agenda_regras"("agenda_id");

-- CreateIndex
CREATE UNIQUE INDEX "captacao_campanhas_slug_key" ON "captacao_campanhas"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "captacao_campanhas_campaign_code_key" ON "captacao_campanhas"("campaign_code");

-- CreateIndex
CREATE INDEX "captacao_campanhas_status_idx" ON "captacao_campanhas"("status");

-- CreateIndex
CREATE INDEX "captacao_campanhas_unit_id_idx" ON "captacao_campanhas"("unit_id");

-- CreateIndex
CREATE INDEX "captacao_campanhas_starts_on_ends_on_idx" ON "captacao_campanhas"("starts_on", "ends_on");

-- CreateIndex
CREATE INDEX "captacao_campanhas_partner_id_idx" ON "captacao_campanhas"("partner_id");

-- CreateIndex
CREATE UNIQUE INDEX "captacao_parceiros_name_key_key" ON "captacao_parceiros"("name_key");

-- CreateIndex
CREATE UNIQUE INDEX "captacao_parceiros_cnpj_key" ON "captacao_parceiros"("cnpj");

-- CreateIndex
CREATE INDEX "captacao_parceiros_active_idx" ON "captacao_parceiros"("active");

-- CreateIndex
CREATE INDEX "captacao_bloqueios_agenda_id_date_idx" ON "captacao_bloqueios"("agenda_id", "date");

-- CreateIndex
CREATE UNIQUE INDEX "captacao_questionarios_agenda_id_version_key" ON "captacao_questionarios"("agenda_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX "captacao_questionarios_one_draft_key" ON "captacao_questionarios"("agenda_id") WHERE (status = 'DRAFT');

-- CreateIndex
CREATE UNIQUE INDEX "captacao_questionarios_one_published_key" ON "captacao_questionarios"("agenda_id") WHERE (status = 'PUBLISHED');

-- CreateIndex
CREATE UNIQUE INDEX "captacao_perguntas_questionario_id_key_key" ON "captacao_perguntas"("questionario_id", "key");

-- CreateIndex
CREATE UNIQUE INDEX "captacao_opcoes_pergunta_id_value_key" ON "captacao_opcoes"("pergunta_id", "value");

-- CreateIndex
CREATE INDEX "captacao_regras_inelegibilidade_questionario_id_idx" ON "captacao_regras_inelegibilidade"("questionario_id");

-- CreateIndex
CREATE UNIQUE INDEX "captacao_agendamentos_token_hash_key" ON "captacao_agendamentos"("token_hash");

-- CreateIndex
CREATE INDEX "captacao_agendamentos_agenda_id_slot_date_status_idx" ON "captacao_agendamentos"("agenda_id", "slot_date", "status");

-- CreateIndex
CREATE INDEX "captacao_agendamentos_agenda_id_slot_start_idx" ON "captacao_agendamentos"("agenda_id", "slot_start");

-- CreateIndex
CREATE INDEX "captacao_agendamentos_created_at_idx" ON "captacao_agendamentos"("created_at");

-- CreateIndex
CREATE INDEX "captacao_agendamentos_person_key_idx" ON "captacao_agendamentos"("person_key");

-- CreateIndex
CREATE INDEX "captacao_agendamentos_agenda_id_ip_hash_slot_date_idx" ON "captacao_agendamentos"("agenda_id", "ip_hash", "slot_date");

-- CreateIndex
CREATE INDEX "captacao_agendamentos_consent_global_version_id_idx" ON "captacao_agendamentos"("consent_global_version_id");

-- CreateIndex
CREATE INDEX "captacao_agendamentos_retention_idx" ON "captacao_agendamentos"("slot_start") WHERE (anonymized_at IS NULL);

-- CreateIndex
CREATE INDEX "captacao_agendamentos_pending_expiry_idx" ON "captacao_agendamentos"("confirm_expires_at") WHERE (status = 'PENDENTE_CONFIRMACAO');

-- CreateIndex
CREATE UNIQUE INDEX "captacao_agendamentos_person_day_active_key" ON "captacao_agendamentos"("agenda_id", "person_key", "slot_date") WHERE (status = ANY (ARRAY['AGENDADO'::text, 'PENDENTE_CONFIRMACAO'::text]));

-- CreateIndex
CREATE UNIQUE INDEX "captacao_agendamentos_ticket_id_key" ON "captacao_agendamentos"("ticket_id") WHERE (ticket_id IS NOT NULL);

-- CreateIndex
CREATE UNIQUE INDEX "captacao_consent_versions_agenda_id_kind_version_key" ON "captacao_consent_versions"("agenda_id", "kind", "version");

-- CreateIndex
CREATE UNIQUE INDEX "captacao_global_consent_versions_kind_version_key" ON "captacao_global_consent_versions"("kind", "version");

-- CreateIndex
CREATE INDEX "captacao_audit_log_at_idx" ON "captacao_audit_log"("at");

-- CreateIndex
CREATE INDEX "captacao_audit_log_agendamento_id_idx" ON "captacao_audit_log"("agendamento_id");

-- CreateIndex
CREATE UNIQUE INDEX "captacao_respostas_agendamento_id_pergunta_id_key" ON "captacao_respostas"("agendamento_id", "pergunta_id");

-- CreateIndex
CREATE INDEX "captacao_email_outbox_status_next_attempt_at_idx" ON "captacao_email_outbox"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "captacao_email_outbox_agendamento_id_idx" ON "captacao_email_outbox"("agendamento_id");

-- CreateIndex
CREATE INDEX "captacao_email_outbox_to_email_created_at_idx" ON "captacao_email_outbox"("to_email", "created_at");

-- CreateIndex
CREATE INDEX "captacao_email_outbox_sent_at_idx" ON "captacao_email_outbox"("sent_at") WHERE (status = 'SENT');

-- CreateIndex
CREATE INDEX "captacao_email_outbox_pending_created_at_idx" ON "captacao_email_outbox"("created_at") WHERE (status = 'PENDING');

-- CreateIndex
CREATE INDEX "captacao_email_quota_recipient_hash_created_at_idx" ON "captacao_email_quota"("recipient_hash", "created_at");

-- CreateIndex
CREATE INDEX "captacao_email_quota_ip_hash_created_at_idx" ON "captacao_email_quota"("ip_hash", "created_at");

-- CreateIndex
CREATE INDEX "captacao_email_quota_created_at_idx" ON "captacao_email_quota"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "captacao_doadores_lookup_key_key" ON "captacao_doadores"("lookup_key");

-- CreateIndex
CREATE INDEX "captacao_doador_codigos_donor_id_purpose_idx" ON "captacao_doador_codigos"("donor_id", "purpose");

-- CreateIndex
CREATE INDEX "captacao_doador_codigos_expires_at_idx" ON "captacao_doador_codigos"("expires_at");

-- AddForeignKey
ALTER TABLE "totems" ADD CONSTRAINT "totems_unit_id_fkey" FOREIGN KEY ("unit_id") REFERENCES "units"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rooms" ADD CONSTRAINT "rooms_unit_id_fkey" FOREIGN KEY ("unit_id") REFERENCES "units"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "room_occupancies" ADD CONSTRAINT "room_occupancies_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "room_cancel_reasons" ADD CONSTRAINT "room_cancel_reasons_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "services"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_unit_id_fkey" FOREIGN KEY ("unit_id") REFERENCES "units"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_workflow_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_totem_id_fkey" FOREIGN KEY ("totem_id") REFERENCES "totems"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ticket_events" ADD CONSTRAINT "ticket_events_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "services"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_steps" ADD CONSTRAINT "workflow_steps_workflow_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_steps" ADD CONSTRAINT "workflow_steps_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "services"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_step_rooms" ADD CONSTRAINT "workflow_step_rooms_workflow_step_id_fkey" FOREIGN KEY ("workflow_step_id") REFERENCES "workflow_steps"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_step_rooms" ADD CONSTRAINT "workflow_step_rooms_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "display_settings" ADD CONSTRAINT "display_settings_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "services"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "display_panel_services" ADD CONSTRAINT "display_panel_services_panel_id_fkey" FOREIGN KEY ("panel_id") REFERENCES "display_settings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "display_panel_services" ADD CONSTRAINT "display_panel_services_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "services"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "display_panel_rooms" ADD CONSTRAINT "display_panel_rooms_panel_id_fkey" FOREIGN KEY ("panel_id") REFERENCES "display_settings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "display_panel_rooms" ADD CONSTRAINT "display_panel_rooms_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_rooms" ADD CONSTRAINT "service_rooms_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "services"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_rooms" ADD CONSTRAINT "service_rooms_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "totem_services" ADD CONSTRAINT "totem_services_totem_id_fkey" FOREIGN KEY ("totem_id") REFERENCES "totems"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "totem_services" ADD CONSTRAINT "totem_services_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "services"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_campanha_id_fkey" FOREIGN KEY ("campanha_id") REFERENCES "captacao_campanhas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_published_questionnaire_id_fkey" FOREIGN KEY ("published_questionnaire_id") REFERENCES "captacao_questionarios"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "captacao_agenda_regras" ADD CONSTRAINT "captacao_agenda_regras_agenda_id_fkey" FOREIGN KEY ("agenda_id") REFERENCES "captacao_agendas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_partner_id_fkey" FOREIGN KEY ("partner_id") REFERENCES "captacao_parceiros"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "captacao_bloqueios" ADD CONSTRAINT "captacao_bloqueios_agenda_id_fkey" FOREIGN KEY ("agenda_id") REFERENCES "captacao_agendas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "captacao_questionarios" ADD CONSTRAINT "captacao_questionarios_agenda_id_fkey" FOREIGN KEY ("agenda_id") REFERENCES "captacao_agendas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "captacao_perguntas" ADD CONSTRAINT "captacao_perguntas_questionario_id_fkey" FOREIGN KEY ("questionario_id") REFERENCES "captacao_questionarios"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "captacao_opcoes" ADD CONSTRAINT "captacao_opcoes_pergunta_id_fkey" FOREIGN KEY ("pergunta_id") REFERENCES "captacao_perguntas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "captacao_regras_inelegibilidade" ADD CONSTRAINT "captacao_regras_inelegibilidade_questionario_id_fkey" FOREIGN KEY ("questionario_id") REFERENCES "captacao_questionarios"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "captacao_regras_inelegibilidade" ADD CONSTRAINT "captacao_regras_inelegibilidade_pergunta_id_fkey" FOREIGN KEY ("pergunta_id") REFERENCES "captacao_perguntas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "captacao_agendamentos" ADD CONSTRAINT "captacao_agendamentos_agenda_id_fkey" FOREIGN KEY ("agenda_id") REFERENCES "captacao_agendas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "captacao_agendamentos" ADD CONSTRAINT "captacao_agendamentos_questionario_id_fkey" FOREIGN KEY ("questionario_id") REFERENCES "captacao_questionarios"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "captacao_agendamentos" ADD CONSTRAINT "captacao_agendamentos_consent_global_version_id_fkey" FOREIGN KEY ("consent_global_version_id") REFERENCES "captacao_global_consent_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "captacao_consent_versions" ADD CONSTRAINT "captacao_consent_versions_agenda_id_fkey" FOREIGN KEY ("agenda_id") REFERENCES "captacao_agendas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "captacao_respostas" ADD CONSTRAINT "captacao_respostas_agendamento_id_fkey" FOREIGN KEY ("agendamento_id") REFERENCES "captacao_agendamentos"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "captacao_respostas" ADD CONSTRAINT "captacao_respostas_pergunta_id_fkey" FOREIGN KEY ("pergunta_id") REFERENCES "captacao_perguntas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "captacao_email_outbox" ADD CONSTRAINT "captacao_email_outbox_agendamento_id_fkey" FOREIGN KEY ("agendamento_id") REFERENCES "captacao_agendamentos"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "captacao_doador_codigos" ADD CONSTRAINT "captacao_doador_codigos_donor_id_fkey" FOREIGN KEY ("donor_id") REFERENCES "captacao_doadores"("id") ON DELETE CASCADE ON UPDATE CASCADE;

