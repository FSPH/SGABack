-- Captação, Fases 5-6: novos status do outbox de e-mail e índice da retenção.
-- Idempotente: pode rodar de novo sem efeito. Não reescreve dados.
--
-- Outbox: PENDING -> SENDING (claim do worker) -> SENT | PENDING (retry) | FAILED; SKIPPED = mailer
-- desabilitado (sem SMTP_HOST) no momento do enfileiramento. A migration anterior só aceitava
-- PENDING/SENT/FAILED; aqui a CHECK é recriada com o conjunto completo (DROP IF EXISTS + ADD).

-- Só substitui a CHECK se ela ainda for a da migration anterior (sem SENDING). Re-executar depois da
-- 20261029000004 (que amplia os kinds com CONFIRMATION_REQUEST) não pode estreitá-la de volta.
DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = '"captacao_email_outbox"'::regclass
          AND conname = 'captacao_email_outbox_kind_status_check'
          AND pg_get_constraintdef(oid) LIKE '%SENDING%'
    ) THEN
        ALTER TABLE "captacao_email_outbox" DROP CONSTRAINT IF EXISTS "captacao_email_outbox_kind_status_check";
        ALTER TABLE "captacao_email_outbox" ADD CONSTRAINT "captacao_email_outbox_kind_status_check"
            CHECK ("kind" IN ('CONFIRMATION', 'CANCELLATION')
               AND "status" IN ('PENDING', 'SENDING', 'SENT', 'FAILED', 'SKIPPED')
               AND "attempts" >= 0);
    END IF;
END $$;

-- Retenção (services/captacaoRetention.ts): candidatos = ainda não anonimizados com horário antes do corte.
CREATE INDEX IF NOT EXISTS "captacao_agendamentos_retention_idx"
    ON "captacao_agendamentos"("slot_start") WHERE "anonymized_at" IS NULL;

-- Limpeza do outbox enviado (SENT há mais de 30 dias).
CREATE INDEX IF NOT EXISTS "captacao_email_outbox_sent_at_idx"
    ON "captacao_email_outbox"("sent_at") WHERE "status" = 'SENT';
