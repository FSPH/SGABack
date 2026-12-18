-- Notificações internas por WhatsApp (Captação): aviso de estoque sanguíneo crítico para os funcionários, via Evolution API.
--  * captacao_notif_wa_config: configuração POR EMPRESA (habilitado, espera aleatória, lote, teto/hora, janela de horário, corpo).
--    Nenhum segredo: a Evolution (URL, chave, instância) fica só no env do servidor.
--  * captacao_notif_wa_destinatarios: telefones da empresa (55 + DDD + celular, só dígitos), nome opcional; opt_out = não recebe.
--  * captacao_notif_wa_outbox: fila própria (mesmo ciclo do captacao_notificacao_outbox); o histórico mostra o telefone mascarado.
--  * auditoria: 4 ações novas no lookup captacao_audit_actions.
-- Nomes de índice/constraint explícitos (<= 63 caracteres), iguais aos `map:` do schema.prisma.
-- Aditiva, idempotente e transacional.
-- Rollback: DROP TABLE das 3 tabelas e DELETE das 4 ações do lookup (só depois de reverter o código).

BEGIN;
SET LOCAL lock_timeout = '15s';

CREATE TABLE IF NOT EXISTS "captacao_notif_wa_config" (
    "id" SERIAL NOT NULL,
    "empresa_operadora_id" INTEGER NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "delay_min_ms" INTEGER NOT NULL DEFAULT 8000,
    "delay_max_ms" INTEGER NOT NULL DEFAULT 20000,
    "batch_size" INTEGER NOT NULL DEFAULT 10,
    "max_per_hour" INTEGER NOT NULL DEFAULT 30,
    "window_start" TEXT NOT NULL DEFAULT '08:00',
    "window_end" TEXT NOT NULL DEFAULT '20:00',
    "timezone" TEXT NOT NULL DEFAULT 'America/Maceio',
    "body" TEXT NOT NULL DEFAULT E'Alerta: o estoque do tipo {{tipoSanguineo}} está em nível {{situacao}}.\n\nQuantidade atual: {{quantidade}}\nMínimo: {{minimo}}\nIdeal: {{ideal}}\nDetectado em: {{detectadoEm}}',
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_by" INTEGER,
    CONSTRAINT "captacao_notif_wa_config_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "captacao_notif_wa_destinatarios" (
    "id" SERIAL NOT NULL,
    "empresa_operadora_id" INTEGER NOT NULL,
    "telefone" TEXT NOT NULL,
    "nome" TEXT,
    "source" TEXT NOT NULL,
    "opt_out" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by" INTEGER,
    CONSTRAINT "captacao_notif_wa_destinatarios_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "captacao_notif_wa_outbox" (
    "id" SERIAL NOT NULL,
    "empresa_operadora_id" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "to_phone" TEXT,
    "to_masked" TEXT NOT NULL,
    "text_body" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_error" TEXT,
    "sent_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "captacao_notif_wa_outbox_pkey" PRIMARY KEY ("id")
);

-- Tenant: FK para a empresa (RESTRICT), sem DEFAULT (toda escrita informa a empresa).
ALTER TABLE "captacao_notif_wa_config" DROP CONSTRAINT IF EXISTS "captacao_notif_wa_config_empresa_operadora_id_fkey";
ALTER TABLE "captacao_notif_wa_config" ADD CONSTRAINT "captacao_notif_wa_config_empresa_operadora_id_fkey"
    FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "captacao_notif_wa_destinatarios" DROP CONSTRAINT IF EXISTS "captacao_notif_wa_destinatarios_empresa_operadora_id_fkey";
ALTER TABLE "captacao_notif_wa_destinatarios" ADD CONSTRAINT "captacao_notif_wa_destinatarios_empresa_operadora_id_fkey"
    FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "captacao_notif_wa_outbox" DROP CONSTRAINT IF EXISTS "captacao_notif_wa_outbox_empresa_operadora_id_fkey";
ALTER TABLE "captacao_notif_wa_outbox" ADD CONSTRAINT "captacao_notif_wa_outbox_empresa_operadora_id_fkey"
    FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE UNIQUE INDEX IF NOT EXISTS "captacao_notif_wa_config_empresa_key" ON "captacao_notif_wa_config"("empresa_operadora_id");
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_notif_wa_dest_empresa_telefone_key"
    ON "captacao_notif_wa_destinatarios"("empresa_operadora_id", "telefone");
CREATE INDEX IF NOT EXISTS "captacao_notif_wa_outbox_empresa_status_next_idx"
    ON "captacao_notif_wa_outbox"("empresa_operadora_id", "status", "next_attempt_at");
CREATE INDEX IF NOT EXISTS "captacao_notif_wa_outbox_empresa_created_idx"
    ON "captacao_notif_wa_outbox"("empresa_operadora_id", "created_at");

-- Limites e domínios (o zod valida antes; o banco é a última barreira).
ALTER TABLE "captacao_notif_wa_config" DROP CONSTRAINT IF EXISTS "captacao_notif_wa_config_limits_check";
ALTER TABLE "captacao_notif_wa_config" ADD CONSTRAINT "captacao_notif_wa_config_limits_check"
    CHECK ("delay_min_ms" >= 0 AND "delay_max_ms" >= "delay_min_ms" AND "delay_max_ms" <= 600000
           AND "batch_size" BETWEEN 1 AND 100 AND "max_per_hour" BETWEEN 1 AND 2000
           AND "window_start" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND "window_end" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
           AND char_length("body") BETWEEN 3 AND 1000
           AND char_length("timezone") BETWEEN 3 AND 64);
ALTER TABLE "captacao_notif_wa_destinatarios" DROP CONSTRAINT IF EXISTS "captacao_notif_wa_destinatarios_source_check";
ALTER TABLE "captacao_notif_wa_destinatarios" ADD CONSTRAINT "captacao_notif_wa_destinatarios_source_check"
    CHECK ("source" IN ('MANUAL', 'CSV') AND "telefone" ~ '^55[0-9]{11}$' AND ("nome" IS NULL OR char_length("nome") <= 120));
ALTER TABLE "captacao_notif_wa_outbox" DROP CONSTRAINT IF EXISTS "captacao_notif_wa_outbox_status_check";
ALTER TABLE "captacao_notif_wa_outbox" ADD CONSTRAINT "captacao_notif_wa_outbox_status_check"
    CHECK ("status" IN ('PENDING', 'SENDING', 'SENT', 'FAILED'));

INSERT INTO "captacao_audit_actions" ("code") VALUES
    ('UPDATE_WHATSAPP_NOTIFICATION_CONFIG'),
    ('ADD_WHATSAPP_NOTIFICATION_RECIPIENTS'),
    ('REMOVE_WHATSAPP_NOTIFICATION_RECIPIENT'),
    ('RESEND_WHATSAPP_NOTIFICATION')
ON CONFLICT ("code") DO NOTHING;

COMMIT;
