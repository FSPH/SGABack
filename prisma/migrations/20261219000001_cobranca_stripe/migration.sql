-- Cobrança (fatia 3): integração Stripe. ADITIVA: só colunas novas (nullable ou com default) + CHECK/índices; nenhuma coluna existente muda.
--  * billing_modules.stripe_product_id / billing_module_prices.stripe_price_id: espelho do catálogo no Stripe (NULL = ainda não sincronizado: pendente).
--    stripe_sync_error guarda só um CÓDIGO curto da última falha de sincronização (nunca a mensagem do Stripe).
--  * billing_subscriptions.collection_method (charge_automatically | send_invoice) e stripe_updated_at (guarda monotônica: um evento/leitura mais
--    antigo nunca sobrescreve um fato mais novo). Idem billing_invoices.stripe_updated_at.
--  * billing_subscription_items.pending_removal_at: módulo que SAI no fim do período (continua contratado até lá).
--  * billing_stripe_events.status: RECEIVED | PROCESSED | FAILED | IGNORED (inbox idempotente do webhook).
-- Idempotente (IF NOT EXISTS), transacional, com lock_timeout.
-- Rollback (manual): ALTER TABLE ... DROP COLUMN IF EXISTS nas colunas acima.

BEGIN;
SET LOCAL lock_timeout = '15s';

ALTER TABLE "billing_modules" ADD COLUMN IF NOT EXISTS "stripe_product_id" TEXT;
ALTER TABLE "billing_modules" ADD COLUMN IF NOT EXISTS "stripe_sync_error" TEXT;
ALTER TABLE "billing_module_prices" ADD COLUMN IF NOT EXISTS "stripe_price_id" TEXT;
ALTER TABLE "billing_module_prices" ADD COLUMN IF NOT EXISTS "stripe_sync_error" TEXT;

ALTER TABLE "billing_subscriptions" ADD COLUMN IF NOT EXISTS "collection_method" TEXT;
ALTER TABLE "billing_subscriptions" ADD COLUMN IF NOT EXISTS "stripe_updated_at" TIMESTAMPTZ(3);
ALTER TABLE "billing_subscription_items" ADD COLUMN IF NOT EXISTS "pending_removal_at" TIMESTAMPTZ(3);
ALTER TABLE "billing_invoices" ADD COLUMN IF NOT EXISTS "stripe_updated_at" TIMESTAMPTZ(3);
ALTER TABLE "billing_stripe_events" ADD COLUMN IF NOT EXISTS "status" TEXT NOT NULL DEFAULT 'RECEIVED';

CREATE UNIQUE INDEX IF NOT EXISTS "billing_modules_stripe_product_id_key" ON "billing_modules"("stripe_product_id");
CREATE UNIQUE INDEX IF NOT EXISTS "billing_module_prices_stripe_price_id_key" ON "billing_module_prices"("stripe_price_id");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'billing_subscriptions_collection_method_check') THEN
    ALTER TABLE "billing_subscriptions" ADD CONSTRAINT "billing_subscriptions_collection_method_check"
      CHECK ("collection_method" IS NULL OR "collection_method" IN ('charge_automatically', 'send_invoice'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'billing_stripe_events_status_check') THEN
    ALTER TABLE "billing_stripe_events" ADD CONSTRAINT "billing_stripe_events_status_check"
      CHECK ("status" IN ('RECEIVED', 'PROCESSED', 'FAILED', 'IGNORED'));
  END IF;
END $$;

-- Eventos já processados antes desta coluna (processed_at preenchido) ficam PROCESSED.
UPDATE "billing_stripe_events" SET "status" = 'PROCESSED' WHERE "processed_at" IS NOT NULL AND "status" = 'RECEIVED';

COMMIT;
