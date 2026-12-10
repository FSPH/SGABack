-- Cobrança (fatia 2/3): conta de cobrança por empresa (1:1), assinatura Stripe, itens (módulo contratado, com a versão de preço) e faturas.
-- ADITIVA: só tabelas novas + BACKFILL de billing_contas. Nenhuma tabela existente é alterada.
--  * billing_contas: estado de acesso (ISENTA|TRIAL|ATIVA|AVISO|RESTRITA|SUSPENSA|CORTADA). Invariantes no banco: exempt <=> ISENTA; isenção exige motivo.
--  * Backfill: TODA empresa existente vira exempt = true, state ISENTA: motivo 'padrao' (empresa Padrão, isenta PERMANENTE) ou 'legado'
--    (as demais: o super-admin revoga a isenção quando quiser cobrar). Empresas criadas DEPOIS nascem não isentas em TRIAL (fatia 2 do app
--    cria a conta; até lá não há conta e nada bloqueia: COBRANCA_ENABLED=false por padrão).
--  * Dinheiro sempre em centavos inteiros (BRL). Ids do Stripe são únicos (idempotência/reconciliação). Sem ON DELETE CASCADE (financeiro).
-- Idempotente (CREATE ... IF NOT EXISTS; backfill com ON CONFLICT DO NOTHING), transacional, com lock_timeout.
-- Rollback (manual, nesta ordem, antes de usar Stripe): DROP TABLE IF EXISTS billing_invoices, billing_subscription_items, billing_subscriptions, billing_contas;

BEGIN;
SET LOCAL lock_timeout = '15s';

CREATE TABLE IF NOT EXISTS "billing_contas" (
    "id" SERIAL NOT NULL,
    "empresa_id" INTEGER NOT NULL,
    "exempt" BOOLEAN NOT NULL DEFAULT false,
    "exempt_reason" TEXT,
    "exempt_by" INTEGER,
    "stripe_customer_id" TEXT,
    "trial_ends_at" TIMESTAMPTZ(3),
    "access_state" TEXT NOT NULL DEFAULT 'TRIAL',
    "access_state_since" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "next_review_at" TIMESTAMPTZ(3),
    "facts_verified_at" TIMESTAMPTZ(3),
    "entitlements_version" INTEGER NOT NULL DEFAULT 0,
    "livemode" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "billing_contas_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "billing_contas_access_state_check" CHECK ("access_state" IN ('ISENTA', 'TRIAL', 'ATIVA', 'AVISO', 'RESTRITA', 'SUSPENSA', 'CORTADA')),
    CONSTRAINT "billing_contas_exempt_state_check" CHECK (("access_state" = 'ISENTA') = "exempt"),
    CONSTRAINT "billing_contas_exempt_reason_check" CHECK (NOT "exempt" OR ("exempt_reason" IS NOT NULL AND length(btrim("exempt_reason")) > 0)),
    CONSTRAINT "billing_contas_empresa_id_fkey" FOREIGN KEY ("empresa_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "billing_subscriptions" (
    "id" SERIAL NOT NULL,
    "conta_id" INTEGER NOT NULL,
    "stripe_subscription_id" TEXT,
    "status" TEXT NOT NULL,
    "current_period_start" TIMESTAMPTZ(3),
    "current_period_end" TIMESTAMPTZ(3),
    "trial_end" TIMESTAMPTZ(3),
    "cancel_at_period_end" BOOLEAN NOT NULL DEFAULT false,
    "canceled_at" TIMESTAMPTZ(3),
    "livemode" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "billing_subscriptions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "billing_subscriptions_status_check" CHECK ("status" IN ('incomplete', 'incomplete_expired', 'trialing', 'active', 'past_due', 'canceled', 'unpaid', 'paused')),
    CONSTRAINT "billing_subscriptions_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "billing_contas"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "billing_subscription_items" (
    "id" SERIAL NOT NULL,
    "subscription_id" INTEGER NOT NULL,
    "module_id" INTEGER NOT NULL,
    -- versão de preço CONTRATADA (imutável): mudar o preço do catálogo não reescreve o item.
    "price_id" INTEGER NOT NULL,
    "stripe_subscription_item_id" TEXT,
    "stripe_price_id" TEXT,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "billing_subscription_items_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "billing_subscription_items_quantity_check" CHECK ("quantity" > 0),
    CONSTRAINT "billing_subscription_items_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "billing_subscriptions"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "billing_subscription_items_module_id_fkey" FOREIGN KEY ("module_id") REFERENCES "billing_modules"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "billing_subscription_items_price_id_fkey" FOREIGN KEY ("price_id") REFERENCES "billing_module_prices"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "billing_invoices" (
    "id" SERIAL NOT NULL,
    "conta_id" INTEGER NOT NULL,
    "subscription_id" INTEGER,
    "stripe_invoice_id" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "amount_due_cents" INTEGER NOT NULL,
    "amount_paid_cents" INTEGER NOT NULL DEFAULT 0,
    "currency" TEXT NOT NULL DEFAULT 'brl',
    "due_date" TIMESTAMPTZ(3),
    "paid_at" TIMESTAMPTZ(3),
    "period_start" TIMESTAMPTZ(3),
    "period_end" TIMESTAMPTZ(3),
    "hosted_invoice_url" TEXT,
    "livemode" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "billing_invoices_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "billing_invoices_status_check" CHECK ("status" IN ('draft', 'open', 'paid', 'uncollectible', 'void')),
    CONSTRAINT "billing_invoices_amounts_check" CHECK ("amount_due_cents" >= 0 AND "amount_paid_cents" >= 0),
    CONSTRAINT "billing_invoices_currency_check" CHECK ("currency" = 'brl'),
    CONSTRAINT "billing_invoices_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "billing_contas"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "billing_invoices_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "billing_subscriptions"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "billing_contas_empresa_id_key" ON "billing_contas"("empresa_id");
CREATE UNIQUE INDEX IF NOT EXISTS "billing_contas_stripe_customer_id_key" ON "billing_contas"("stripe_customer_id");
CREATE INDEX IF NOT EXISTS "billing_contas_access_state_next_review_at_idx" ON "billing_contas"("access_state", "next_review_at");
CREATE UNIQUE INDEX IF NOT EXISTS "billing_subscriptions_stripe_subscription_id_key" ON "billing_subscriptions"("stripe_subscription_id");
CREATE INDEX IF NOT EXISTS "billing_subscriptions_conta_id_idx" ON "billing_subscriptions"("conta_id");
CREATE UNIQUE INDEX IF NOT EXISTS "billing_subscription_items_subscription_id_module_id_key" ON "billing_subscription_items"("subscription_id", "module_id");
CREATE UNIQUE INDEX IF NOT EXISTS "billing_subscription_items_stripe_subscription_item_id_key" ON "billing_subscription_items"("stripe_subscription_item_id");
CREATE INDEX IF NOT EXISTS "billing_subscription_items_module_id_idx" ON "billing_subscription_items"("module_id");
CREATE INDEX IF NOT EXISTS "billing_subscription_items_price_id_idx" ON "billing_subscription_items"("price_id");
CREATE UNIQUE INDEX IF NOT EXISTS "billing_invoices_stripe_invoice_id_key" ON "billing_invoices"("stripe_invoice_id");
CREATE INDEX IF NOT EXISTS "billing_invoices_conta_id_due_date_idx" ON "billing_invoices"("conta_id", "due_date");
CREATE INDEX IF NOT EXISTS "billing_invoices_subscription_id_idx" ON "billing_invoices"("subscription_id");

-- Backfill: toda empresa existente fica ISENTA (a Padrão, permanente). NOT EXISTS + ON CONFLICT => reexecutável.
INSERT INTO "billing_contas" ("empresa_id", "exempt", "exempt_reason", "access_state")
SELECT e."id", true, CASE WHEN e."slug" = 'padrao' THEN 'padrao' ELSE 'legado' END, 'ISENTA'
  FROM "empresas_operadoras" e
ON CONFLICT ("empresa_id") DO NOTHING;

COMMIT;
