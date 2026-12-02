-- Captação: check-in gera a senha prioritária "Agendado".
-- ADITIVA e idempotente (INSERT ... ON CONFLICT DO NOTHING; ADD COLUMN / CREATE INDEX IF NOT EXISTS). Não edita
-- migrations anteriores nem apaga dado. APLICAR ANTES do código novo (o código lê/grava ticket_id e usa o tipo).
--
-- 1) Tipo de prioridade do sistema "Agendado" (code 'scheduled'). Se já existir um tipo com esse code, não é alterado.
--    O CRUD admin (routes/admin.ts) bloqueia excluir/desativar/trocar o code.
-- 2) captacao_agendamentos.ticket_id: senha gerada no check-in (COMPARECEU). Sem FK rígida de propósito: o ciclo de
--    vida das senhas é independente (ex.: limpeza do histórico) e o agendamento não pode ser bloqueado por isso.
--    Índice único parcial: uma senha pertence a no máximo um agendamento (idempotência do check-in).
-- Reversão (manual, se preciso): DROP INDEX do índice abaixo, DROP COLUMN ticket_id e, se não houver senha
-- emitida, DELETE do tipo 'scheduled'.

INSERT INTO "priority_types" ("name", "description", "emoji", "code", "is_active", "display_order", "createdAt", "updatedAt")
VALUES ('Agendado', 'Doador com agendamento (check-in da captação)', '📅', 'scheduled', TRUE, 100, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("code") DO NOTHING;

ALTER TABLE "captacao_agendamentos" ADD COLUMN IF NOT EXISTS "ticket_id" INTEGER;

CREATE UNIQUE INDEX IF NOT EXISTS "captacao_agendamentos_ticket_id_key"
    ON "captacao_agendamentos" ("ticket_id") WHERE "ticket_id" IS NOT NULL;
