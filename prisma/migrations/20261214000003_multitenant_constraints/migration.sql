-- Multi-tenant, PASSO 3/3: NOT NULL + DEFAULT, FKs, índices e uniques COMPOSTOS com a empresa.
--  * empresa_operadora_id NOT NULL (antes, re-backfill idempotente de linhas que o app antigo gravou entre os passos 2 e 3)
--    com DEFAULT 1 (empresa Padrão): TRANSITÓRIO, para o código atual (que ainda não informa o tenant) seguir inserindo; o
--    DEFAULT cai em migration própria quando o runtime escopar cada módulo por tenant (fatias 4-5);
--  * FK -> empresas_operadoras (RESTRICT) e índice por tenant em todas as tabelas com coluna direta;
--  * uniques globais viram compostos: system_settings (PK empresa+key), operator_directory (PK empresa+operator_id),
--    priority_types(code), captacao_agendas(slug), captacao_campanhas(slug, campaign_code), captacao_tipos_acao(nome_key),
--    captacao_parceiros(name_key, cnpj), captacao_doadores(lookup_key), captacao_global_consent_versions(kind, version);
--    a FK tickets.priority_type -> priority_types(code) vira composta (empresa, code), mantendo NOT VALID (histórico órfão tolerado);
--  * singletons POR EMPRESA: captacao_pagina_agendamento e captacao_global_consent_head perdem o CHECK id = 1, ganham id por
--    sequência (a Padrão mantém id 1) e UNIQUE(empresa_operadora_id); as funções dos triggers do consentimento passam a escopar
--    por empresa (versão G-n e ponteiro vigente são POR EMPRESA);
--  * ficam GLOBAIS de propósito: campanhas.invite_short_code (/c/<código> resolve a empresa pelo código) e
--    captacao_agendamentos.token_hash (token público resolve a empresa pelo agendamento), captacao_audit_actions (lookup).
-- Idempotente (IF [NOT] EXISTS, DROP CONSTRAINT IF EXISTS antes de ADD, DO blocks para as trocas de PK) e transacional.
-- Rollback: reverter o código; DROP das FKs/índices novos; recriar os UNIQUEs/PK/FK antigos (ver 0_baseline e 20261205000001);
-- ALTER COLUMN empresa_operadora_id DROP NOT NULL/DROP DEFAULT. Só é seguro enquanto houver UMA empresa (as compostas deixam de
-- valer assim que uma segunda empresa gravar um slug/code repetido).

BEGIN;
SET LOCAL lock_timeout = '15s';

-- ─── 1. Re-backfill defensivo (no-op quando o passo 2 pegou tudo) ───────────
UPDATE "units" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "totems" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "services" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "rooms" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "tickets" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "ticket_events" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "workflows" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "display_settings" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "priority_types" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "system_settings" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "operator_directory" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "captacao_agendas" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "captacao_campanhas" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "captacao_tipos_acao" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "captacao_parceiros" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "captacao_agendamentos" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "captacao_audit_log" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "captacao_email_outbox" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "captacao_email_quota" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "captacao_doadores" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "captacao_doador_codigos" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "captacao_pagina_agendamento" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
-- consentimento global: triggers de imutabilidade fora só durante estes UPDATEs (mesma transação; ver o passo 2)
ALTER TABLE "captacao_global_consent_versions" DISABLE TRIGGER "captacao_global_consent_versions_immutable";
ALTER TABLE "captacao_global_consent_head" DISABLE TRIGGER "captacao_global_consent_head_check_update";
UPDATE "captacao_global_consent_versions" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "captacao_global_consent_head" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
ALTER TABLE "captacao_global_consent_versions" ENABLE TRIGGER "captacao_global_consent_versions_immutable";
ALTER TABLE "captacao_global_consent_head" ENABLE TRIGGER "captacao_global_consent_head_check_update";

-- ─── 2. NOT NULL + DEFAULT 1 (transitório) ──────────────────────────────────
ALTER TABLE "units" ALTER COLUMN "empresa_operadora_id" SET NOT NULL, ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;
ALTER TABLE "totems" ALTER COLUMN "empresa_operadora_id" SET NOT NULL, ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;
ALTER TABLE "services" ALTER COLUMN "empresa_operadora_id" SET NOT NULL, ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;
ALTER TABLE "rooms" ALTER COLUMN "empresa_operadora_id" SET NOT NULL, ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;
ALTER TABLE "tickets" ALTER COLUMN "empresa_operadora_id" SET NOT NULL, ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;
ALTER TABLE "ticket_events" ALTER COLUMN "empresa_operadora_id" SET NOT NULL, ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;
ALTER TABLE "workflows" ALTER COLUMN "empresa_operadora_id" SET NOT NULL, ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;
ALTER TABLE "display_settings" ALTER COLUMN "empresa_operadora_id" SET NOT NULL, ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;
ALTER TABLE "priority_types" ALTER COLUMN "empresa_operadora_id" SET NOT NULL, ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;
ALTER TABLE "system_settings" ALTER COLUMN "empresa_operadora_id" SET NOT NULL, ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;
ALTER TABLE "operator_directory" ALTER COLUMN "empresa_operadora_id" SET NOT NULL, ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;
ALTER TABLE "captacao_agendas" ALTER COLUMN "empresa_operadora_id" SET NOT NULL, ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;
ALTER TABLE "captacao_campanhas" ALTER COLUMN "empresa_operadora_id" SET NOT NULL, ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;
ALTER TABLE "captacao_tipos_acao" ALTER COLUMN "empresa_operadora_id" SET NOT NULL, ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;
ALTER TABLE "captacao_parceiros" ALTER COLUMN "empresa_operadora_id" SET NOT NULL, ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;
ALTER TABLE "captacao_agendamentos" ALTER COLUMN "empresa_operadora_id" SET NOT NULL, ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;
ALTER TABLE "captacao_global_consent_versions" ALTER COLUMN "empresa_operadora_id" SET NOT NULL, ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;
ALTER TABLE "captacao_global_consent_head" ALTER COLUMN "empresa_operadora_id" SET NOT NULL, ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;
ALTER TABLE "captacao_audit_log" ALTER COLUMN "empresa_operadora_id" SET NOT NULL, ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;
ALTER TABLE "captacao_email_outbox" ALTER COLUMN "empresa_operadora_id" SET NOT NULL, ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;
ALTER TABLE "captacao_email_quota" ALTER COLUMN "empresa_operadora_id" SET NOT NULL, ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;
ALTER TABLE "captacao_doadores" ALTER COLUMN "empresa_operadora_id" SET NOT NULL, ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;
ALTER TABLE "captacao_doador_codigos" ALTER COLUMN "empresa_operadora_id" SET NOT NULL, ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;
ALTER TABLE "captacao_pagina_agendamento" ALTER COLUMN "empresa_operadora_id" SET NOT NULL, ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;

-- ─── 3. PKs compostas (system_settings, operator_directory) ─────────────────
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'public.system_settings'::regclass AND c.contype = 'p' AND cardinality(c.conkey) = 2) THEN
        ALTER TABLE "system_settings" DROP CONSTRAINT "system_settings_pkey";
        ALTER TABLE "system_settings" ADD CONSTRAINT "system_settings_pkey" PRIMARY KEY ("empresa_operadora_id", "key");
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'public.operator_directory'::regclass AND c.contype = 'p' AND cardinality(c.conkey) = 2) THEN
        ALTER TABLE "operator_directory" DROP CONSTRAINT "operator_directory_pkey";
        ALTER TABLE "operator_directory" ADD CONSTRAINT "operator_directory_pkey" PRIMARY KEY ("empresa_operadora_id", "operator_id");
    END IF;
END $$;

-- ─── 4. FKs para empresas_operadoras (RESTRICT: empresa nunca é excluída, só desativada) ─
ALTER TABLE "units" DROP CONSTRAINT IF EXISTS "units_empresa_operadora_id_fkey";
ALTER TABLE "units" ADD CONSTRAINT "units_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "totems" DROP CONSTRAINT IF EXISTS "totems_empresa_operadora_id_fkey";
ALTER TABLE "totems" ADD CONSTRAINT "totems_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "services" DROP CONSTRAINT IF EXISTS "services_empresa_operadora_id_fkey";
ALTER TABLE "services" ADD CONSTRAINT "services_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "rooms" DROP CONSTRAINT IF EXISTS "rooms_empresa_operadora_id_fkey";
ALTER TABLE "rooms" ADD CONSTRAINT "rooms_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "tickets" DROP CONSTRAINT IF EXISTS "tickets_empresa_operadora_id_fkey";
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ticket_events" DROP CONSTRAINT IF EXISTS "ticket_events_empresa_operadora_id_fkey";
ALTER TABLE "ticket_events" ADD CONSTRAINT "ticket_events_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "workflows" DROP CONSTRAINT IF EXISTS "workflows_empresa_operadora_id_fkey";
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "display_settings" DROP CONSTRAINT IF EXISTS "display_settings_empresa_operadora_id_fkey";
ALTER TABLE "display_settings" ADD CONSTRAINT "display_settings_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "priority_types" DROP CONSTRAINT IF EXISTS "priority_types_empresa_operadora_id_fkey";
ALTER TABLE "priority_types" ADD CONSTRAINT "priority_types_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "system_settings" DROP CONSTRAINT IF EXISTS "system_settings_empresa_operadora_id_fkey";
ALTER TABLE "system_settings" ADD CONSTRAINT "system_settings_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "operator_directory" DROP CONSTRAINT IF EXISTS "operator_directory_empresa_operadora_id_fkey";
ALTER TABLE "operator_directory" ADD CONSTRAINT "operator_directory_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_empresa_operadora_id_fkey";
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_empresa_operadora_id_fkey";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "captacao_tipos_acao" DROP CONSTRAINT IF EXISTS "captacao_tipos_acao_empresa_operadora_id_fkey";
ALTER TABLE "captacao_tipos_acao" ADD CONSTRAINT "captacao_tipos_acao_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "captacao_parceiros" DROP CONSTRAINT IF EXISTS "captacao_parceiros_empresa_operadora_id_fkey";
ALTER TABLE "captacao_parceiros" ADD CONSTRAINT "captacao_parceiros_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "captacao_agendamentos" DROP CONSTRAINT IF EXISTS "captacao_agendamentos_empresa_operadora_id_fkey";
ALTER TABLE "captacao_agendamentos" ADD CONSTRAINT "captacao_agendamentos_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "captacao_global_consent_versions" DROP CONSTRAINT IF EXISTS "captacao_global_consent_versions_empresa_operadora_id_fkey";
ALTER TABLE "captacao_global_consent_versions" ADD CONSTRAINT "captacao_global_consent_versions_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "captacao_global_consent_head" DROP CONSTRAINT IF EXISTS "captacao_global_consent_head_empresa_operadora_id_fkey";
ALTER TABLE "captacao_global_consent_head" ADD CONSTRAINT "captacao_global_consent_head_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "captacao_audit_log" DROP CONSTRAINT IF EXISTS "captacao_audit_log_empresa_operadora_id_fkey";
ALTER TABLE "captacao_audit_log" ADD CONSTRAINT "captacao_audit_log_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "captacao_email_outbox" DROP CONSTRAINT IF EXISTS "captacao_email_outbox_empresa_operadora_id_fkey";
ALTER TABLE "captacao_email_outbox" ADD CONSTRAINT "captacao_email_outbox_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "captacao_email_quota" DROP CONSTRAINT IF EXISTS "captacao_email_quota_empresa_operadora_id_fkey";
ALTER TABLE "captacao_email_quota" ADD CONSTRAINT "captacao_email_quota_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "captacao_doadores" DROP CONSTRAINT IF EXISTS "captacao_doadores_empresa_operadora_id_fkey";
ALTER TABLE "captacao_doadores" ADD CONSTRAINT "captacao_doadores_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "captacao_doador_codigos" DROP CONSTRAINT IF EXISTS "captacao_doador_codigos_empresa_operadora_id_fkey";
ALTER TABLE "captacao_doador_codigos" ADD CONSTRAINT "captacao_doador_codigos_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "captacao_pagina_agendamento" DROP CONSTRAINT IF EXISTS "captacao_pagina_agendamento_empresa_operadora_id_fkey";
ALTER TABLE "captacao_pagina_agendamento" ADD CONSTRAINT "captacao_pagina_agendamento_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ─── 5. Índice por tenant (system_settings/operator_directory: coberto pela PK; head/página: UNIQUE abaixo) ─
CREATE INDEX IF NOT EXISTS "units_empresa_operadora_id_idx" ON "units"("empresa_operadora_id");
CREATE INDEX IF NOT EXISTS "totems_empresa_operadora_id_idx" ON "totems"("empresa_operadora_id");
CREATE INDEX IF NOT EXISTS "services_empresa_operadora_id_idx" ON "services"("empresa_operadora_id");
CREATE INDEX IF NOT EXISTS "rooms_empresa_operadora_id_idx" ON "rooms"("empresa_operadora_id");
CREATE INDEX IF NOT EXISTS "tickets_empresa_operadora_id_idx" ON "tickets"("empresa_operadora_id");
CREATE INDEX IF NOT EXISTS "ticket_events_empresa_operadora_id_idx" ON "ticket_events"("empresa_operadora_id");
CREATE INDEX IF NOT EXISTS "workflows_empresa_operadora_id_idx" ON "workflows"("empresa_operadora_id");
CREATE INDEX IF NOT EXISTS "display_settings_empresa_operadora_id_idx" ON "display_settings"("empresa_operadora_id");
CREATE INDEX IF NOT EXISTS "priority_types_empresa_operadora_id_idx" ON "priority_types"("empresa_operadora_id");
CREATE INDEX IF NOT EXISTS "captacao_agendas_empresa_operadora_id_idx" ON "captacao_agendas"("empresa_operadora_id");
CREATE INDEX IF NOT EXISTS "captacao_campanhas_empresa_operadora_id_idx" ON "captacao_campanhas"("empresa_operadora_id");
CREATE INDEX IF NOT EXISTS "captacao_tipos_acao_empresa_operadora_id_idx" ON "captacao_tipos_acao"("empresa_operadora_id");
CREATE INDEX IF NOT EXISTS "captacao_parceiros_empresa_operadora_id_idx" ON "captacao_parceiros"("empresa_operadora_id");
CREATE INDEX IF NOT EXISTS "captacao_agendamentos_empresa_operadora_id_idx" ON "captacao_agendamentos"("empresa_operadora_id");
CREATE INDEX IF NOT EXISTS "captacao_global_consent_versions_empresa_operadora_id_idx" ON "captacao_global_consent_versions"("empresa_operadora_id");
CREATE INDEX IF NOT EXISTS "captacao_audit_log_empresa_operadora_id_idx" ON "captacao_audit_log"("empresa_operadora_id");
CREATE INDEX IF NOT EXISTS "captacao_email_outbox_empresa_operadora_id_idx" ON "captacao_email_outbox"("empresa_operadora_id");
CREATE INDEX IF NOT EXISTS "captacao_email_quota_empresa_operadora_id_idx" ON "captacao_email_quota"("empresa_operadora_id");
CREATE INDEX IF NOT EXISTS "captacao_doadores_empresa_operadora_id_idx" ON "captacao_doadores"("empresa_operadora_id");
CREATE INDEX IF NOT EXISTS "captacao_doador_codigos_empresa_operadora_id_idx" ON "captacao_doador_codigos"("empresa_operadora_id");

-- ─── 6. Uniques compostos (cria os novos ANTES de remover os globais) ───────
CREATE UNIQUE INDEX IF NOT EXISTS "priority_types_empresa_operadora_id_code_key" ON "priority_types"("empresa_operadora_id", "code");
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_agendas_empresa_operadora_id_slug_key" ON "captacao_agendas"("empresa_operadora_id", "slug");
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_campanhas_empresa_operadora_id_slug_key" ON "captacao_campanhas"("empresa_operadora_id", "slug");
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_campanhas_empresa_operadora_id_campaign_code_key" ON "captacao_campanhas"("empresa_operadora_id", "campaign_code");
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_tipos_acao_empresa_operadora_id_nome_key_key" ON "captacao_tipos_acao"("empresa_operadora_id", "nome_key");
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_parceiros_empresa_operadora_id_name_key_key" ON "captacao_parceiros"("empresa_operadora_id", "name_key");
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_parceiros_empresa_operadora_id_cnpj_key" ON "captacao_parceiros"("empresa_operadora_id", "cnpj");
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_doadores_empresa_operadora_id_lookup_key_key" ON "captacao_doadores"("empresa_operadora_id", "lookup_key");
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_global_consent_versions_empresa_operadora_id_kind__key" ON "captacao_global_consent_versions"("empresa_operadora_id", "kind", "version");

-- tickets.priority_type -> priority_types(code) vira composta (empresa, code). NOT VALID como a original (20261205000001):
-- senha histórica com código de prioridade removido é tolerada; só linhas novas/alteradas são checadas.
ALTER TABLE "tickets" DROP CONSTRAINT IF EXISTS "tickets_priority_type_fkey";
ALTER TABLE "tickets" DROP CONSTRAINT IF EXISTS "tickets_empresa_operadora_id_priority_type_fkey";
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_empresa_operadora_id_priority_type_fkey"
    FOREIGN KEY ("empresa_operadora_id", "priority_type") REFERENCES "priority_types"("empresa_operadora_id", "code") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

DROP INDEX IF EXISTS "priority_types_code_key";
DROP INDEX IF EXISTS "captacao_agendas_slug_key";
DROP INDEX IF EXISTS "captacao_campanhas_slug_key";
DROP INDEX IF EXISTS "captacao_campanhas_campaign_code_key";
DROP INDEX IF EXISTS "captacao_tipos_acao_nome_key_key";
DROP INDEX IF EXISTS "captacao_parceiros_name_key_key";
DROP INDEX IF EXISTS "captacao_parceiros_cnpj_key";
DROP INDEX IF EXISTS "captacao_doadores_lookup_key_key";
DROP INDEX IF EXISTS "captacao_global_consent_versions_kind_version_key";

-- ─── 7. Singletons POR EMPRESA (página de agendamento e ponteiro do consentimento global) ─
ALTER TABLE "captacao_pagina_agendamento" DROP CONSTRAINT IF EXISTS "captacao_pagina_agendamento_single_check";
ALTER TABLE "captacao_global_consent_head" DROP CONSTRAINT IF EXISTS "captacao_global_consent_head_single_row_check";

CREATE SEQUENCE IF NOT EXISTS captacao_pagina_agendamento_id_seq;
ALTER TABLE "captacao_pagina_agendamento" ALTER COLUMN "id" SET DEFAULT nextval('captacao_pagina_agendamento_id_seq');
ALTER SEQUENCE captacao_pagina_agendamento_id_seq OWNED BY "captacao_pagina_agendamento"."id";
SELECT setval('captacao_pagina_agendamento_id_seq', GREATEST((SELECT max("id") FROM "captacao_pagina_agendamento"), 1));

CREATE SEQUENCE IF NOT EXISTS captacao_global_consent_head_id_seq;
ALTER TABLE "captacao_global_consent_head" ALTER COLUMN "id" SET DEFAULT nextval('captacao_global_consent_head_id_seq');
ALTER SEQUENCE captacao_global_consent_head_id_seq OWNED BY "captacao_global_consent_head"."id";
SELECT setval('captacao_global_consent_head_id_seq', GREATEST((SELECT max("id") FROM "captacao_global_consent_head"), 1));

CREATE UNIQUE INDEX IF NOT EXISTS "captacao_pagina_agendamento_empresa_operadora_id_key" ON "captacao_pagina_agendamento"("empresa_operadora_id");
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_global_consent_head_empresa_operadora_id_key" ON "captacao_global_consent_head"("empresa_operadora_id");

-- Funções dos triggers do consentimento global: a versão G-<n>, a unicidade (kind, version) e o ponteiro vigente passam a ser
-- POR EMPRESA. Mesma assinatura e mesmos triggers (definições em expectedDbObjects inalteradas); só o corpo escopa por tenant.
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
               WHERE v."empresa_operadora_id" = NEW."empresa_operadora_id" AND v."kind" = NEW."kind" AND v."version" = NEW."version") THEN
        RAISE EXCEPTION 'a versão % do tipo % já existe (imutável)', NEW."version", NEW."kind";
    END IF;

    SELECT h."current_version" INTO head_version FROM "captacao_global_consent_head" h
     WHERE h."empresa_operadora_id" = NEW."empresa_operadora_id";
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
    IF NEW."empresa_operadora_id" IS DISTINCT FROM OLD."empresa_operadora_id" THEN
        RAISE EXCEPTION 'o ponteiro do consentimento global não muda de empresa';
    END IF;
    IF NEW."current_version" IS NULL OR NEW."current_version" !~ '^G-[1-9][0-9]*$' THEN
        RAISE EXCEPTION 'o ponteiro do consentimento global não pode voltar a vazio nem receber versão inválida';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM "captacao_global_consent_versions" v
                   WHERE v."empresa_operadora_id" = NEW."empresa_operadora_id" AND v."version" = NEW."current_version") THEN
        RAISE EXCEPTION 'a versão % não existe em captacao_global_consent_versions', NEW."current_version";
    END IF;
    IF OLD."current_version" IS NOT NULL
       AND substring(NEW."current_version" FROM 3)::NUMERIC <= substring(OLD."current_version" FROM 3)::NUMERIC THEN
        RAISE EXCEPTION 'o ponteiro só avança (% -> % recusado)', OLD."current_version", NEW."current_version";
    END IF;
    RETURN NEW;
END;
$function$;

-- ─── 8. Verificação: nada sem tenant, FKs válidas (exceto a NOT VALID de propósito), triggers de imutabilidade ligados ─
DO $$
DECLARE
    t TEXT;
    n BIGINT;
BEGIN
    FOREACH t IN ARRAY ARRAY['units', 'totems', 'services', 'rooms', 'tickets', 'ticket_events', 'workflows', 'display_settings', 'priority_types', 'system_settings', 'operator_directory', 'captacao_agendas', 'captacao_campanhas', 'captacao_tipos_acao', 'captacao_parceiros', 'captacao_agendamentos', 'captacao_global_consent_versions', 'captacao_global_consent_head', 'captacao_audit_log', 'captacao_email_outbox', 'captacao_email_quota', 'captacao_doadores', 'captacao_doador_codigos', 'captacao_pagina_agendamento']
    LOOP
        EXECUTE format('SELECT count(*) FROM %I WHERE empresa_operadora_id IS NULL', t) INTO n;
        IF n > 0 THEN
            RAISE EXCEPTION '% tem % linha(s) sem empresa_operadora_id', t, n;
        END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_constraint c
                WHERE c.contype = 'f' AND NOT c.convalidated AND c.connamespace = 'public'::regnamespace
                  AND c.conname LIKE '%\_empresa\_operadora\_id\_fkey' AND c.conname <> 'tickets_empresa_operadora_id_priority_type_fkey') THEN
        RAISE EXCEPTION 'FK de tenant NOT VALID';
    END IF;
    IF (SELECT count(*) FROM pg_trigger t2 WHERE NOT t2.tgisinternal AND t2.tgenabled = 'O'
          AND t2.tgname IN ('captacao_global_consent_versions_immutable', 'captacao_global_consent_head_check_update')) <> 2 THEN
        RAISE EXCEPTION 'triggers de imutabilidade do consentimento global desabilitados';
    END IF;
END $$;

COMMIT;
