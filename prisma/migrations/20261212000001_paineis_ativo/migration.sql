-- Painéis de TV do protótipo:
--  * display_settings.is_active (padrão true): painel desativado sai do ar (o link público devolve "não encontrado" e ele não aparece
--    na lista de seleção do aplicativo) e a configuração é mantida.
--  * display_settings.unit_id (nulo): unidade do painel. Painel sem serviços e sem salas escolhidos passa a chamar TODOS os serviços
--    ativos da unidade (serviço novo entra sozinho). Painéis antigos ficam com unit_id nulo e se comportam como antes.
-- Aditiva, idempotente e transacional. Rollback: ALTER TABLE display_settings DROP COLUMN is_active, DROP COLUMN unit_id
-- (só depois de reverter o código).

BEGIN;
SET LOCAL lock_timeout = '15s';

ALTER TABLE "display_settings" ADD COLUMN IF NOT EXISTS "is_active" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "display_settings" ADD COLUMN IF NOT EXISTS "unit_id" INTEGER;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'display_settings_unit_id_fkey') THEN
    ALTER TABLE "display_settings"
      ADD CONSTRAINT "display_settings_unit_id_fkey" FOREIGN KEY ("unit_id") REFERENCES "units"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "display_settings_unit_id_idx" ON "display_settings"("unit_id");

COMMIT;
