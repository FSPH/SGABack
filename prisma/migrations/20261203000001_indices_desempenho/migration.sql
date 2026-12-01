-- Fase 3 da refatoração do banco: índices das consultas quentes e remoção dos redundantes (cobertos por outro índice
-- com as mesmas colunas iniciais). Sem CONCURRENTLY (o Prisma roda o arquivo como um script só); no deploy a API está
-- parada e o lock_timeout evita espera indefinida. Idempotente e transacional.
--   tickets: fila/callNext/display (status, service_id, dia), numeração (service_id, dia), ativas da sala
--            (room_id, status, dia), alternância/últimas chamadas (room_id, called_at DESC);
--   captacao_agendamentos: dia/calendário (slot_date, slot_start, id) e busca por CPF/e-mail só em não anonimizados.
-- Candidatos por USO (agendamentos(created_at), email_outbox(to_email, created_at)) ficam: removê-los exige
-- pg_stat_user_indexes de produção (ver docs/banco-refatoracao.md).

BEGIN;
SET LOCAL lock_timeout = '15s';

CREATE INDEX IF NOT EXISTS "tickets_status_service_id_createdAt_idx" ON "tickets"("status", "service_id", "createdAt");
CREATE INDEX IF NOT EXISTS "tickets_service_id_createdAt_idx" ON "tickets"("service_id", "createdAt");
CREATE INDEX IF NOT EXISTS "tickets_room_id_status_createdAt_idx" ON "tickets"("room_id", "status", "createdAt");
CREATE INDEX IF NOT EXISTS "tickets_room_id_called_at_idx" ON "tickets"("room_id", "called_at" DESC);
CREATE INDEX IF NOT EXISTS "captacao_agendamentos_slot_date_slot_start_id_idx" ON "captacao_agendamentos"("slot_date", "slot_start", "id");
CREATE INDEX IF NOT EXISTS "captacao_agendamentos_donor_cpf_idx" ON "captacao_agendamentos"("donor_cpf") WHERE (anonymized_at IS NULL);
CREATE INDEX IF NOT EXISTS "captacao_agendamentos_donor_email_idx" ON "captacao_agendamentos"("donor_email") WHERE (anonymized_at IS NULL);

-- Redundantes: cada um é prefixo de um índice/UNIQUE que continua existindo.
DROP INDEX IF EXISTS "tickets_service_id_idx";                    -- (service_id, createdAt)
DROP INDEX IF EXISTS "tickets_unit_id_idx";                       -- tickets_unit_id_createdAt_idx
DROP INDEX IF EXISTS "tickets_status_idx";                        -- (status, service_id, createdAt)
DROP INDEX IF EXISTS "room_occupancies_room_id_idx";              -- UNIQUE (room_id, operator_id)
DROP INDEX IF EXISTS "service_rooms_service_id_idx";              -- UNIQUE (service_id, room_id)
DROP INDEX IF EXISTS "workflow_step_rooms_workflow_step_id_idx";  -- UNIQUE (workflow_step_id, room_id)
DROP INDEX IF EXISTS "display_panel_services_panel_id_idx";       -- UNIQUE (panel_id, service_id)
DROP INDEX IF EXISTS "display_panel_rooms_panel_id_idx";          -- UNIQUE (panel_id, room_id)

COMMIT;
