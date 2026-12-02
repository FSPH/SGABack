-- Analytics: linha do tempo de tickets (ticket_events) + índices de consulta. Idempotente.
-- Sem backfill: o histórico anterior a esta migration não tem eventos (e não é inventado).

CREATE TABLE IF NOT EXISTS "ticket_events" (
    "id" BIGSERIAL NOT NULL,
    "ticket_id" INTEGER NOT NULL,
    "event_type" TEXT NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "room_id" INTEGER,
    "operator_id" INTEGER,
    "from_status" TEXT,
    "to_status" TEXT,
    "step" INTEGER,
    "reason" TEXT,

    CONSTRAINT "ticket_events_pkey" PRIMARY KEY ("id")
);

DO $$ BEGIN
    ALTER TABLE "ticket_events" ADD CONSTRAINT "ticket_events_ticket_id_fkey"
        FOREIGN KEY ("ticket_id") REFERENCES "tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS "ticket_events_ticket_id_occurred_at_idx" ON "ticket_events"("ticket_id", "occurred_at");
CREATE INDEX IF NOT EXISTS "ticket_events_event_type_occurred_at_idx" ON "ticket_events"("event_type", "occurred_at");

CREATE INDEX IF NOT EXISTS "tickets_unit_id_createdAt_idx" ON "tickets"("unit_id", "createdAt");
CREATE INDEX IF NOT EXISTS "tickets_createdAt_idx" ON "tickets"("createdAt");
CREATE INDEX IF NOT EXISTS "tickets_finished_at_idx" ON "tickets"("finished_at");
CREATE INDEX IF NOT EXISTS "tickets_called_at_idx" ON "tickets"("called_at");
CREATE INDEX IF NOT EXISTS "tickets_operator_id_idx" ON "tickets"("operator_id");
