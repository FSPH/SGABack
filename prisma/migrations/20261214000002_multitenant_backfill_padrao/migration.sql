-- Multi-tenant, PASSO 2/3: empresa 'Padrão' + backfill do legado.
--  * cria a empresa Padrão (id 1, slug 'padrao') com teto de permissões VAZIO (fail-closed): quem define o teto é o super-admin
--    (script de seed da fatia 3); o catálogo de permissões NÃO é criado aqui (é sincronizado em runtime a partir do código);
--  * preenche empresa_operadora_id = 1 em TODAS as linhas existentes das tabelas com coluna direta.
-- NÃO cria papéis (não há papéis semente: roles nascem por tela) nem usuário: o super-admin inicial vem de script (hash argon2id de senha informada na hora via variável de ambiente),
-- nunca de SQL com senha fixa.
-- Idempotente (INSERT ... ON CONFLICT DO NOTHING; UPDATE só onde a coluna ainda é NULL) e transacional.
-- Volume: o UPDATE reescreve as linhas de cada tabela uma vez (tickets/ticket_events são as maiores); lock_timeout de 15 s
-- aborta a migration inteira (nada fica pela metade) se alguma tabela estiver travada por outra transação.
-- Rollback: UPDATE <t> SET empresa_operadora_id = NULL (só antes do passo 3); DELETE FROM empresas_operadoras WHERE id = 1.

BEGIN;
SET LOCAL lock_timeout = '15s';

INSERT INTO "empresas_operadoras" ("id", "nome", "slug") VALUES (1, 'Padrão', 'padrao') ON CONFLICT DO NOTHING;

-- a linha 1 TEM de ser a Padrão (um banco com outra empresa de id 1 não é um estado que esta migration saiba corrigir)
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM "empresas_operadoras" WHERE "id" = 1 AND "slug" = 'padrao') THEN
        RAISE EXCEPTION 'empresas_operadoras.id = 1 não é a empresa Padrão (slug padrao): estado inesperado, abortando o backfill';
    END IF;
END $$;

-- próximas empresas começam em 2
SELECT setval(pg_get_serial_sequence('empresas_operadoras', 'id'), GREATEST((SELECT max("id") FROM "empresas_operadoras"), 1));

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
-- Consentimento global: versões são IMUTÁVEIS e o ponteiro só avança (triggers barram qualquer UPDATE). O backfill do tenant não
-- muda o conteúdo da prova, então os triggers de UPDATE ficam desabilitados SÓ durante estes dois UPDATEs, na mesma transação
-- (DDL transacional: nenhuma outra sessão enxerga o estado desabilitado) e são reabilitados em seguida.
ALTER TABLE "captacao_global_consent_versions" DISABLE TRIGGER "captacao_global_consent_versions_immutable";
ALTER TABLE "captacao_global_consent_head" DISABLE TRIGGER "captacao_global_consent_head_check_update";
UPDATE "captacao_global_consent_versions" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "captacao_global_consent_head" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
ALTER TABLE "captacao_global_consent_versions" ENABLE TRIGGER "captacao_global_consent_versions_immutable";
ALTER TABLE "captacao_global_consent_head" ENABLE TRIGGER "captacao_global_consent_head_check_update";
UPDATE "captacao_audit_log" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "captacao_email_outbox" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "captacao_email_quota" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "captacao_doadores" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "captacao_doador_codigos" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;
UPDATE "captacao_pagina_agendamento" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;

-- nada ficou sem tenant e os triggers de imutabilidade voltaram a valer
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM "captacao_global_consent_versions" WHERE "empresa_operadora_id" IS NULL)
       OR EXISTS (SELECT 1 FROM "captacao_global_consent_head" WHERE "empresa_operadora_id" IS NULL) THEN
        RAISE EXCEPTION 'backfill do consentimento global incompleto';
    END IF;
    IF (SELECT count(*) FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgenabled = 'O'
          AND t.tgname IN ('captacao_global_consent_versions_immutable', 'captacao_global_consent_head_check_update')) <> 2 THEN
        RAISE EXCEPTION 'triggers de imutabilidade do consentimento global não foram reabilitados';
    END IF;
END $$;

COMMIT;
