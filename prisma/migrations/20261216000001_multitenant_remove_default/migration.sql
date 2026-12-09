-- Multi-tenant, fatia 6: remove o DEFAULT 1 TRANSITÓRIO de empresa_operadora_id (introduzido em 20261214000003).
-- Depois das fatias 4-5 todo INSERT do runtime informa a empresa explicitamente (db() escopado injeta/valida o tenant e o
-- Prisma Client passou a exigir o campo no tipo). Sem DEFAULT, qualquer escrita que esqueça o tenant falha no banco (NOT NULL),
-- em vez de cair silenciosamente na empresa Padrão.
-- Idempotente: percorre o catálogo e só altera colunas que ainda têm DEFAULT (2ª execução = no-op). Transacional.
-- PRÉ-REQUISITO: aplicar só com o código da fatia 6 no ar (o app antigo insere sem tenant e passaria a falhar).
-- Rollback (manual, só se precisar voltar ao código anterior): para cada tabela da lista abaixo,
--   ALTER TABLE "<tabela>" ALTER COLUMN "empresa_operadora_id" SET DEFAULT 1;
-- (tabelas: units, totems, services, rooms, tickets, ticket_events, workflows, display_settings, priority_types, system_settings,
--  operator_directory, captacao_agendas, captacao_campanhas, captacao_tipos_acao, captacao_parceiros, captacao_agendamentos,
--  captacao_global_consent_versions, captacao_global_consent_head, captacao_audit_log, captacao_email_outbox, captacao_email_quota,
--  captacao_doadores, captacao_doador_codigos, captacao_pagina_agendamento).

BEGIN;
SET LOCAL lock_timeout = '15s';

DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT table_name
      FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND column_name = 'empresa_operadora_id'
       AND column_default IS NOT NULL
  LOOP
    EXECUTE format('ALTER TABLE %I.%I ALTER COLUMN "empresa_operadora_id" DROP DEFAULT', current_schema(), r.table_name);
  END LOOP;
END $$;

COMMIT;
