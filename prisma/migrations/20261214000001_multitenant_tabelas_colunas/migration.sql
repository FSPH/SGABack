-- Multi-tenant (Empresa Operadora) + identidade própria, PASSO 1/3: estrutura NOVA e ADITIVA.
--  * tabelas novas: empresas_operadoras, users, permissions, roles, role_permissions, user_roles, user_permission_overrides,
--    refresh_tokens (sessões), auth_audit_log (com PK/FK/UNIQUE/CHECK próprios: nascem vazias, sem risco);
--  * coluna empresa_operadora_id NULLABLE (sem FK, sem índice, sem default) nas tabelas que carregam o tenant diretamente
--    (raízes e tabelas de alto volume/sensíveis). Filhos sem coluna herdam via FK. O backfill é o passo 2 (20261214000002)
--    e o NOT NULL + FK + índices + uniques compostos é o passo 3 (20261214000003).
-- Nada é dropado nem reescrito aqui; o app atual (barramento) continua funcionando (colunas novas ignoradas).
-- Aditiva, idempotente (CREATE/ADD ... IF NOT EXISTS; constraints com DROP IF EXISTS) e transacional.
-- Rollback (só antes do passo 3 e depois de reverter o código): DROP TABLE auth_audit_log, refresh_tokens, user_permission_overrides,
-- user_roles, role_permissions, roles, permissions, users, empresas_operadoras (nessa ordem); ALTER TABLE <t> DROP COLUMN empresa_operadora_id.

BEGIN;
SET LOCAL lock_timeout = '15s';

-- ─── Tabelas novas ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "empresas_operadoras" (
    "id" SERIAL NOT NULL,
    "nome" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "cnpj" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    -- teto de permissões que a empresa pode conceder (chaves do catálogo). Vazio = nada (fail-closed); o super-admin define.
    "permissoes_teto" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "empresas_operadoras_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "users" (
    "id" SERIAL NOT NULL,
    "empresa_operadora_id" INTEGER,
    "nome" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "is_super_admin" BOOLEAN NOT NULL DEFAULT false,
    "is_empresa_admin" BOOLEAN NOT NULL DEFAULT false,
    "must_change_password" BOOLEAN NOT NULL DEFAULT true,
    "last_login_at" TIMESTAMPTZ(3),
    "failed_attempts" INTEGER NOT NULL DEFAULT 0,
    "locked_until" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "permissions" (
    "key" TEXT NOT NULL,
    "modulo" TEXT NOT NULL,
    "descricao" TEXT,
    "platform_only" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "permissions_pkey" PRIMARY KEY ("key")
);

CREATE TABLE IF NOT EXISTS "roles" (
    "id" SERIAL NOT NULL,
    "empresa_operadora_id" INTEGER NOT NULL,
    "nome" TEXT NOT NULL,
    "descricao" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "roles_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "role_permissions" (
    "role_id" INTEGER NOT NULL,
    "permission_key" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "role_permissions_pkey" PRIMARY KEY ("role_id", "permission_key")
);

CREATE TABLE IF NOT EXISTS "user_roles" (
    "user_id" INTEGER NOT NULL,
    "role_id" INTEGER NOT NULL,
    "empresa_operadora_id" INTEGER NOT NULL,
    "assigned_by" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "user_roles_pkey" PRIMARY KEY ("user_id", "role_id")
);

CREATE TABLE IF NOT EXISTS "user_permission_overrides" (
    "user_id" INTEGER NOT NULL,
    "permission_key" TEXT NOT NULL,
    "effect" TEXT NOT NULL,
    "created_by" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "user_permission_overrides_pkey" PRIMARY KEY ("user_id", "permission_key")
);

CREATE TABLE IF NOT EXISTS "refresh_tokens" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "token_hash" TEXT NOT NULL,
    "family_id" UUID NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "revoked_at" TIMESTAMPTZ(3),
    "replaced_by_id" INTEGER,
    "last_used_at" TIMESTAMPTZ(3),
    "ip_hash" TEXT,
    "user_agent" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "refresh_tokens_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "auth_audit_log" (
    "id" BIGSERIAL NOT NULL,
    "empresa_operadora_id" INTEGER,
    "event" TEXT NOT NULL,
    "actor_user_id" INTEGER,
    "target_user_id" INTEGER,
    "ip_hash" TEXT,
    "details" JSONB,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "auth_audit_log_pkey" PRIMARY KEY ("id")
);

-- ─── Índices das tabelas novas ──────────────────────────────────────────────
CREATE UNIQUE INDEX IF NOT EXISTS "empresas_operadoras_slug_key" ON "empresas_operadoras"("slug");
CREATE UNIQUE INDEX IF NOT EXISTS "empresas_operadoras_cnpj_key" ON "empresas_operadoras"("cnpj");
CREATE INDEX IF NOT EXISTS "users_empresa_operadora_id_idx" ON "users"("empresa_operadora_id");
CREATE UNIQUE INDEX IF NOT EXISTS "users_empresa_operadora_id_email_key" ON "users"("empresa_operadora_id", "email");
-- alvo das FKs compostas de user_roles (usuário e papel da MESMA empresa)
CREATE UNIQUE INDEX IF NOT EXISTS "users_id_empresa_key" ON "users"("id", "empresa_operadora_id");
-- super-admin (sem empresa): o UNIQUE composto não deduplica NULL, então o e-mail é único em índice parcial
CREATE UNIQUE INDEX IF NOT EXISTS "users_super_admin_email_key" ON "users"("email") WHERE empresa_operadora_id IS NULL;
CREATE INDEX IF NOT EXISTS "permissions_modulo_idx" ON "permissions"("modulo");
CREATE UNIQUE INDEX IF NOT EXISTS "roles_empresa_operadora_id_nome_key" ON "roles"("empresa_operadora_id", "nome");
CREATE UNIQUE INDEX IF NOT EXISTS "roles_id_empresa_key" ON "roles"("id", "empresa_operadora_id");
CREATE INDEX IF NOT EXISTS "role_permissions_permission_key_idx" ON "role_permissions"("permission_key");
CREATE INDEX IF NOT EXISTS "user_roles_role_id_idx" ON "user_roles"("role_id");
CREATE INDEX IF NOT EXISTS "user_permission_overrides_permission_key_idx" ON "user_permission_overrides"("permission_key");
CREATE UNIQUE INDEX IF NOT EXISTS "refresh_tokens_token_hash_key" ON "refresh_tokens"("token_hash");
CREATE INDEX IF NOT EXISTS "refresh_tokens_user_id_idx" ON "refresh_tokens"("user_id");
CREATE INDEX IF NOT EXISTS "refresh_tokens_family_id_idx" ON "refresh_tokens"("family_id");
CREATE INDEX IF NOT EXISTS "refresh_tokens_expires_at_idx" ON "refresh_tokens"("expires_at");
CREATE INDEX IF NOT EXISTS "auth_audit_log_empresa_operadora_id_at_idx" ON "auth_audit_log"("empresa_operadora_id", "at");
CREATE INDEX IF NOT EXISTS "auth_audit_log_actor_user_id_at_idx" ON "auth_audit_log"("actor_user_id", "at");
CREATE INDEX IF NOT EXISTS "auth_audit_log_event_at_idx" ON "auth_audit_log"("event", "at");

-- ─── FKs das tabelas novas (RESTRICT: a empresa nunca é excluída, só desativada) ─
ALTER TABLE "users" DROP CONSTRAINT IF EXISTS "users_empresa_operadora_id_fkey";
ALTER TABLE "users" ADD CONSTRAINT "users_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "roles" DROP CONSTRAINT IF EXISTS "roles_empresa_operadora_id_fkey";
ALTER TABLE "roles" ADD CONSTRAINT "roles_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "role_permissions" DROP CONSTRAINT IF EXISTS "role_permissions_role_id_fkey";
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_role_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "role_permissions" DROP CONSTRAINT IF EXISTS "role_permissions_permission_key_fkey";
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_permission_key_fkey" FOREIGN KEY ("permission_key") REFERENCES "permissions"("key") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "user_roles" DROP CONSTRAINT IF EXISTS "user_roles_user_id_empresa_operadora_id_fkey";
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_user_id_empresa_operadora_id_fkey" FOREIGN KEY ("user_id", "empresa_operadora_id") REFERENCES "users"("id", "empresa_operadora_id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "user_roles" DROP CONSTRAINT IF EXISTS "user_roles_role_id_empresa_operadora_id_fkey";
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_role_id_empresa_operadora_id_fkey" FOREIGN KEY ("role_id", "empresa_operadora_id") REFERENCES "roles"("id", "empresa_operadora_id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "user_permission_overrides" DROP CONSTRAINT IF EXISTS "user_permission_overrides_user_id_fkey";
ALTER TABLE "user_permission_overrides" ADD CONSTRAINT "user_permission_overrides_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "user_permission_overrides" DROP CONSTRAINT IF EXISTS "user_permission_overrides_permission_key_fkey";
ALTER TABLE "user_permission_overrides" ADD CONSTRAINT "user_permission_overrides_permission_key_fkey" FOREIGN KEY ("permission_key") REFERENCES "permissions"("key") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "refresh_tokens" DROP CONSTRAINT IF EXISTS "refresh_tokens_user_id_fkey";
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "refresh_tokens" DROP CONSTRAINT IF EXISTS "refresh_tokens_replaced_by_id_fkey";
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_replaced_by_id_fkey" FOREIGN KEY ("replaced_by_id") REFERENCES "refresh_tokens"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "auth_audit_log" DROP CONSTRAINT IF EXISTS "auth_audit_log_empresa_operadora_id_fkey";
ALTER TABLE "auth_audit_log" ADD CONSTRAINT "auth_audit_log_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ─── CHECKs (tabelas novas, vazias: já nascem validados) ────────────────────
ALTER TABLE "empresas_operadoras" DROP CONSTRAINT IF EXISTS "empresas_operadoras_slug_check";
ALTER TABLE "empresas_operadoras" ADD CONSTRAINT "empresas_operadoras_slug_check"
    CHECK ("slug" ~ '^[a-z0-9]([a-z0-9-]{0,48}[a-z0-9])?$' AND "slug" NOT IN ('api', 'admin', 'platform', 'plataforma', 'login', 'public', 'publico'));
ALTER TABLE "empresas_operadoras" DROP CONSTRAINT IF EXISTS "empresas_operadoras_len_check";
ALTER TABLE "empresas_operadoras" ADD CONSTRAINT "empresas_operadoras_len_check"
    CHECK (char_length("nome") BETWEEN 1 AND 120 AND ("cnpj" IS NULL OR "cnpj" ~ '^[0-9]{14}$') AND cardinality("permissoes_teto") <= 500);

ALTER TABLE "users" DROP CONSTRAINT IF EXISTS "users_tenant_check";
-- empresa NULL SÓ para super-admin; todo outro usuário pertence a uma empresa
ALTER TABLE "users" ADD CONSTRAINT "users_tenant_check"
    CHECK (("is_super_admin" AND "empresa_operadora_id" IS NULL) OR (NOT "is_super_admin" AND "empresa_operadora_id" IS NOT NULL));
ALTER TABLE "users" DROP CONSTRAINT IF EXISTS "users_admin_kind_check";
ALTER TABLE "users" ADD CONSTRAINT "users_admin_kind_check" CHECK (NOT ("is_super_admin" AND "is_empresa_admin"));
ALTER TABLE "users" DROP CONSTRAINT IF EXISTS "users_email_check";
ALTER TABLE "users" ADD CONSTRAINT "users_email_check" CHECK ("email" = lower("email") AND char_length("email") BETWEEN 3 AND 254 AND position('@' IN "email") > 1);
ALTER TABLE "users" DROP CONSTRAINT IF EXISTS "users_len_check";
ALTER TABLE "users" ADD CONSTRAINT "users_len_check" CHECK (char_length("nome") BETWEEN 1 AND 120 AND char_length("password_hash") > 0 AND "failed_attempts" >= 0);

ALTER TABLE "permissions" DROP CONSTRAINT IF EXISTS "permissions_key_check";
ALTER TABLE "permissions" ADD CONSTRAINT "permissions_key_check"
    CHECK ("key" ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$' AND char_length("key") <= 100 AND char_length("modulo") BETWEEN 1 AND 60);

ALTER TABLE "roles" DROP CONSTRAINT IF EXISTS "roles_len_check";
ALTER TABLE "roles" ADD CONSTRAINT "roles_len_check" CHECK (char_length("nome") BETWEEN 1 AND 80);

ALTER TABLE "user_permission_overrides" DROP CONSTRAINT IF EXISTS "user_permission_overrides_effect_check";
ALTER TABLE "user_permission_overrides" ADD CONSTRAINT "user_permission_overrides_effect_check" CHECK ("effect" IN ('GRANT', 'DENY'));

ALTER TABLE "refresh_tokens" DROP CONSTRAINT IF EXISTS "refresh_tokens_check";
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_check"
    CHECK ("token_hash" ~ '^[0-9a-f]{64}$' AND "expires_at" > "created_at" AND ("user_agent" IS NULL OR char_length("user_agent") <= 300));

ALTER TABLE "auth_audit_log" DROP CONSTRAINT IF EXISTS "auth_audit_log_event_check";
ALTER TABLE "auth_audit_log" ADD CONSTRAINT "auth_audit_log_event_check" CHECK ("event" ~ '^[a-z][a-z0-9_.]*$' AND char_length("event") <= 64);

-- ─── Coluna do tenant (NULLABLE) nas tabelas existentes ─────────────────────
ALTER TABLE "units" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;
ALTER TABLE "totems" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;
ALTER TABLE "services" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;
ALTER TABLE "rooms" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;
ALTER TABLE "tickets" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;
ALTER TABLE "ticket_events" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;
-- workflows: serviceId é opcional (SET NULL), então não há caminho garantido até o tenant por FK: coluna direta
ALTER TABLE "workflows" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;
ALTER TABLE "display_settings" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;
ALTER TABLE "priority_types" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;
ALTER TABLE "system_settings" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;
ALTER TABLE "operator_directory" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;
ALTER TABLE "captacao_agendas" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;
ALTER TABLE "captacao_campanhas" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;
ALTER TABLE "captacao_tipos_acao" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;
ALTER TABLE "captacao_parceiros" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;
ALTER TABLE "captacao_agendamentos" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;
ALTER TABLE "captacao_global_consent_versions" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;
ALTER TABLE "captacao_global_consent_head" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;
ALTER TABLE "captacao_audit_log" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;
ALTER TABLE "captacao_email_outbox" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;
ALTER TABLE "captacao_email_quota" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;
ALTER TABLE "captacao_doadores" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;
ALTER TABLE "captacao_doador_codigos" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;
ALTER TABLE "captacao_pagina_agendamento" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;

COMMIT;
