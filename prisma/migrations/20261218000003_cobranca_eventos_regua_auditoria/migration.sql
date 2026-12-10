-- Cobrança (fatia 3/3): eventos do Stripe (inbox idempotente), régua de inadimplência (global + override por empresa), histórico de
-- estado de acesso e auditoria. ADITIVA: só tabelas novas + a linha GLOBAL da régua.
--  * billing_stripe_events: stripe_event_id UNIQUE (idempotência do webhook); o payload fica no banco para reprocesso (retenção: fatia do webhook).
--  * billing_regua: empresa_id NULL = régua GLOBAL (exatamente uma, índice parcial; todos os campos obrigatórios); empresa_id preenchido =
--    OVERRIDE campo a campo (NULL = herda do global). Dias = dias APÓS O VENCIMENTO da fatura em aberto, ESTRITAMENTE crescentes:
--    dias_aviso < dias_restrita < dias_suspensa < dias_cortada (o CHECK vale para os campos presentes; a ordem do resultado mesclado
--    global+override é validada na aplicação). Padrão: trial 14 dias (0 = sem trial), aviso 0 (no vencimento), restrita 10, suspensa 30,
--    cortada 60; stale_hours 48 = idade máxima de um fato do Stripe antes de reverificar.
--  * billing_state_history: toda transição de access_state (append-only por convenção da aplicação).
--  * billing_audit_log: ações administrativas (ator, ação, motivo, detalhes); empresa_id NULL = ação global (catálogo/régua).
-- Idempotente (CREATE ... IF NOT EXISTS; semente com WHERE NOT EXISTS), transacional, com lock_timeout.
-- Rollback (manual): DROP TABLE IF EXISTS billing_audit_log, billing_state_history, billing_regua, billing_stripe_events;

BEGIN;
SET LOCAL lock_timeout = '15s';

CREATE TABLE IF NOT EXISTS "billing_stripe_events" (
    "id" BIGSERIAL NOT NULL,
    "stripe_event_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "livemode" BOOLEAN NOT NULL DEFAULT false,
    "payload" JSONB NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMPTZ(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    CONSTRAINT "billing_stripe_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "billing_stripe_events_attempts_check" CHECK ("attempts" >= 0)
);

CREATE TABLE IF NOT EXISTS "billing_regua" (
    "id" SERIAL NOT NULL,
    "empresa_id" INTEGER,
    "trial_days" INTEGER,
    "dias_aviso" INTEGER,
    "dias_restrita" INTEGER,
    "dias_suspensa" INTEGER,
    "dias_cortada" INTEGER,
    "stale_hours" INTEGER,
    "updated_by" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "billing_regua_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "billing_regua_ranges_check" CHECK (
        "trial_days" BETWEEN 0 AND 365 AND "stale_hours" BETWEEN 1 AND 720
        AND "dias_aviso" BETWEEN 0 AND 730 AND "dias_restrita" BETWEEN 0 AND 730 AND "dias_suspensa" BETWEEN 0 AND 730 AND "dias_cortada" BETWEEN 0 AND 730
    ),
    CONSTRAINT "billing_regua_order_check" CHECK ("dias_aviso" < "dias_restrita" AND "dias_restrita" < "dias_suspensa" AND "dias_suspensa" < "dias_cortada"),
    CONSTRAINT "billing_regua_global_complete_check" CHECK (
        "empresa_id" IS NOT NULL
        OR ("trial_days" IS NOT NULL AND "dias_aviso" IS NOT NULL AND "dias_restrita" IS NOT NULL AND "dias_suspensa" IS NOT NULL AND "dias_cortada" IS NOT NULL AND "stale_hours" IS NOT NULL)
    ),
    CONSTRAINT "billing_regua_empresa_id_fkey" FOREIGN KEY ("empresa_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "billing_state_history" (
    "id" BIGSERIAL NOT NULL,
    "conta_id" INTEGER NOT NULL,
    "from_state" TEXT,
    "to_state" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "actor_user_id" INTEGER,
    "details" JSONB,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "billing_state_history_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "billing_state_history_states_check" CHECK (
        "to_state" IN ('ISENTA', 'TRIAL', 'ATIVA', 'AVISO', 'RESTRITA', 'SUSPENSA', 'CORTADA')
        AND ("from_state" IS NULL OR "from_state" IN ('ISENTA', 'TRIAL', 'ATIVA', 'AVISO', 'RESTRITA', 'SUSPENSA', 'CORTADA'))
    ),
    CONSTRAINT "billing_state_history_source_check" CHECK ("source" IN ('sistema', 'stripe', 'super_admin')),
    CONSTRAINT "billing_state_history_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "billing_contas"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "billing_audit_log" (
    "id" BIGSERIAL NOT NULL,
    "empresa_id" INTEGER,
    "actor_user_id" INTEGER,
    "action" TEXT NOT NULL,
    "motivo" TEXT,
    "details" JSONB,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "billing_audit_log_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "billing_audit_log_empresa_id_fkey" FOREIGN KEY ("empresa_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "billing_stripe_events_stripe_event_id_key" ON "billing_stripe_events"("stripe_event_id");
CREATE INDEX IF NOT EXISTS "billing_stripe_events_processed_at_received_at_idx" ON "billing_stripe_events"("processed_at", "received_at");
-- NULLs são distintos em UNIQUE: o override é único por empresa; o global (NULL) é único pelo índice parcial de expressão constante.
CREATE UNIQUE INDEX IF NOT EXISTS "billing_regua_empresa_id_key" ON "billing_regua"("empresa_id");
CREATE UNIQUE INDEX IF NOT EXISTS "billing_regua_global_key" ON "billing_regua"((true)) WHERE "empresa_id" IS NULL;
CREATE INDEX IF NOT EXISTS "billing_state_history_conta_id_at_idx" ON "billing_state_history"("conta_id", "at");
CREATE INDEX IF NOT EXISTS "billing_audit_log_empresa_id_at_idx" ON "billing_audit_log"("empresa_id", "at");
CREATE INDEX IF NOT EXISTS "billing_audit_log_action_at_idx" ON "billing_audit_log"("action", "at");

-- Régua GLOBAL padrão (única; reexecutável).
INSERT INTO "billing_regua" ("empresa_id", "trial_days", "dias_aviso", "dias_restrita", "dias_suspensa", "dias_cortada", "stale_hours")
SELECT NULL, 14, 0, 10, 30, 60, 48
 WHERE NOT EXISTS (SELECT 1 FROM "billing_regua" WHERE "empresa_id" IS NULL);

COMMIT;
