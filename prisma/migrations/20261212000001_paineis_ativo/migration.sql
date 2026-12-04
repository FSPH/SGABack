-- Painéis de TV: ativar/desativar. display_settings.is_active (padrão true): painel desativado sai do ar (o link público devolve
-- "não encontrado" e ele não aparece na lista de seleção do aplicativo) e a configuração é mantida.
-- Aditiva, idempotente e transacional. Rollback: ALTER TABLE display_settings DROP COLUMN is_active (só depois de reverter o código).

BEGIN;
SET LOCAL lock_timeout = '15s';

ALTER TABLE "display_settings" ADD COLUMN IF NOT EXISTS "is_active" BOOLEAN NOT NULL DEFAULT true;

COMMIT;
