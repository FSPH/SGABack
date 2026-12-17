-- Notificações internas por e-mail (Captação): aviso de estoque sanguíneo crítico para os funcionários da fundação.
--  * captacao_notificacao_config: configuração POR EMPRESA (habilitado, espera aleatória, lote, teto/hora, janela de horário, assunto e corpo).
--    Nenhum segredo: o envio usa só o SMTP do sistema (env).
--  * captacao_notificacao_destinatarios: lista de e-mails da empresa (usuários, digitados, CSV); opt_out = descadastrado.
--  * captacao_notificacao_outbox: fila própria (mesmo ciclo do captacao_email_outbox); o histórico mostra o destinatário mascarado.
--  * auditoria: 4 ações novas no lookup captacao_audit_actions.
-- Aditiva, idempotente e transacional. Rollback: DROP TABLE das 3 tabelas e DELETE das 4 ações do lookup e array_remove da permissão em billing_modules (só depois de reverter o código).

BEGIN;
SET LOCAL lock_timeout = '15s';

CREATE TABLE IF NOT EXISTS "captacao_notificacao_config" (
    "id" SERIAL NOT NULL,
    "empresa_operadora_id" INTEGER NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "delay_min_ms" INTEGER NOT NULL DEFAULT 2000,
    "delay_max_ms" INTEGER NOT NULL DEFAULT 8000,
    "batch_size" INTEGER NOT NULL DEFAULT 20,
    "max_per_hour" INTEGER NOT NULL DEFAULT 100,
    "window_start" TEXT NOT NULL DEFAULT '08:00',
    "window_end" TEXT NOT NULL DEFAULT '20:00',
    "timezone" TEXT NOT NULL DEFAULT 'America/Maceio',
    "subject" TEXT NOT NULL DEFAULT 'Alerta: estoque de sangue {{tipoSanguineo}} em nível {{situacao}}',
    "body" TEXT NOT NULL DEFAULT E'O estoque do tipo {{tipoSanguineo}} está em nível {{situacao}}.\n\nQuantidade atual: {{quantidade}}\nMínimo: {{minimo}}\nIdeal: {{ideal}}\nDetectado em: {{detectadoEm}}',
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_by" INTEGER,
    CONSTRAINT "captacao_notificacao_config_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "captacao_notificacao_destinatarios" (
    "id" SERIAL NOT NULL,
    "empresa_operadora_id" INTEGER NOT NULL,
    "email" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "opt_out" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by" INTEGER,
    CONSTRAINT "captacao_notificacao_destinatarios_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "captacao_notificacao_outbox" (
    "id" SERIAL NOT NULL,
    "empresa_operadora_id" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "to_email" TEXT,
    "to_masked" TEXT NOT NULL,
    "subject" TEXT,
    "html_body" TEXT,
    "text_body" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_error" TEXT,
    "sent_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "captacao_notificacao_outbox_pkey" PRIMARY KEY ("id")
);

-- Tenant: FK para a empresa (RESTRICT), sem DEFAULT (toda escrita informa a empresa).
ALTER TABLE "captacao_notificacao_config" DROP CONSTRAINT IF EXISTS "captacao_notificacao_config_empresa_operadora_id_fkey";
ALTER TABLE "captacao_notificacao_config" ADD CONSTRAINT "captacao_notificacao_config_empresa_operadora_id_fkey"
    FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "captacao_notificacao_destinatarios" DROP CONSTRAINT IF EXISTS "captacao_notificacao_destinatarios_empresa_operadora_id_fkey";
ALTER TABLE "captacao_notificacao_destinatarios" ADD CONSTRAINT "captacao_notificacao_destinatarios_empresa_operadora_id_fkey"
    FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "captacao_notificacao_outbox" DROP CONSTRAINT IF EXISTS "captacao_notificacao_outbox_empresa_operadora_id_fkey";
ALTER TABLE "captacao_notificacao_outbox" ADD CONSTRAINT "captacao_notificacao_outbox_empresa_operadora_id_fkey"
    FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE UNIQUE INDEX IF NOT EXISTS "captacao_notificacao_config_empresa_operadora_id_key" ON "captacao_notificacao_config"("empresa_operadora_id");
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_notificacao_destinatarios_empresa_operadora_id_email_key"
    ON "captacao_notificacao_destinatarios"("empresa_operadora_id", "email");
CREATE INDEX IF NOT EXISTS "captacao_notificacao_outbox_empresa_operadora_id_status_next_attempt_at_idx"
    ON "captacao_notificacao_outbox"("empresa_operadora_id", "status", "next_attempt_at");
CREATE INDEX IF NOT EXISTS "captacao_notificacao_outbox_empresa_operadora_id_created_at_idx"
    ON "captacao_notificacao_outbox"("empresa_operadora_id", "created_at");

-- Limites e domínios (o zod valida antes; o banco é a última barreira).
ALTER TABLE "captacao_notificacao_config" DROP CONSTRAINT IF EXISTS "captacao_notificacao_config_limits_check";
ALTER TABLE "captacao_notificacao_config" ADD CONSTRAINT "captacao_notificacao_config_limits_check"
    CHECK ("delay_min_ms" >= 0 AND "delay_max_ms" >= "delay_min_ms" AND "delay_max_ms" <= 600000
           AND "batch_size" BETWEEN 1 AND 200 AND "max_per_hour" BETWEEN 1 AND 5000
           AND "window_start" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND "window_end" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
           AND char_length("subject") BETWEEN 3 AND 150 AND char_length("body") BETWEEN 3 AND 5000
           AND char_length("timezone") BETWEEN 3 AND 64);
ALTER TABLE "captacao_notificacao_destinatarios" DROP CONSTRAINT IF EXISTS "captacao_notificacao_destinatarios_source_check";
ALTER TABLE "captacao_notificacao_destinatarios" ADD CONSTRAINT "captacao_notificacao_destinatarios_source_check"
    CHECK ("source" IN ('USER', 'MANUAL', 'CSV') AND "email" = lower("email") AND char_length("email") <= 254);
ALTER TABLE "captacao_notificacao_outbox" DROP CONSTRAINT IF EXISTS "captacao_notificacao_outbox_status_check";
ALTER TABLE "captacao_notificacao_outbox" ADD CONSTRAINT "captacao_notificacao_outbox_status_check"
    CHECK ("status" IN ('PENDING', 'SENDING', 'SENT', 'FAILED'));

INSERT INTO "captacao_audit_actions" ("code") VALUES
    ('UPDATE_NOTIFICATION_CONFIG'),
    ('ADD_NOTIFICATION_RECIPIENTS'),
    ('REMOVE_NOTIFICATION_RECIPIENT'),
    ('RESEND_NOTIFICATION')
ON CONFLICT ("code") DO NOTHING;

-- A permissão nova (sistema.notificacoes.gerir, só do administrador) pertence ao módulo comercial "captacao" (permission_modules),
-- como sistema.consentimento.gerir; sem isso o gate de cobrança a trataria como fora de qualquer módulo contratado.
UPDATE "billing_modules"
   SET "permission_modules" = array_append("permission_modules", 'sistema.notificacoes.gerir')
 WHERE "code" = 'captacao' AND NOT ('sistema.notificacoes.gerir' = ANY("permission_modules"));

COMMIT;
