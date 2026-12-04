-- Prioridades do protótipo: nível na fila e ícone.
--  * priority_level (1 a 99, padrão 1): maior nível é chamado primeiro; no mesmo nível vale a ordem de chegada. Os tipos já
--    cadastrados ficam em 1 (todos iguais = a ordem de chegada de hoje não muda). O nível 0 é o atendimento normal (não é tipo).
--  * icon: nome do ícone da biblioteca Lucide (texto curto, só letras minúsculas, números e hífen); NULL = continua o emoji.
-- Aditiva, idempotente e transacional. Rollback: ALTER TABLE priority_types DROP COLUMN priority_level, DROP COLUMN icon
-- (só depois de reverter o código).

BEGIN;
SET LOCAL lock_timeout = '15s';

ALTER TABLE "priority_types" ADD COLUMN IF NOT EXISTS "priority_level" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "priority_types" ADD COLUMN IF NOT EXISTS "icon" TEXT;

ALTER TABLE "priority_types" DROP CONSTRAINT IF EXISTS "priority_types_level_check";
ALTER TABLE "priority_types" ADD CONSTRAINT "priority_types_level_check" CHECK ("priority_level" BETWEEN 1 AND 99);
ALTER TABLE "priority_types" DROP CONSTRAINT IF EXISTS "priority_types_icon_check";
ALTER TABLE "priority_types" ADD CONSTRAINT "priority_types_icon_check" CHECK ("icon" IS NULL OR "icon" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length("icon") <= 60);

COMMIT;
