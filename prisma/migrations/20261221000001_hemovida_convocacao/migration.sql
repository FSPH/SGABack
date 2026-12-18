-- Hemovida: convocação de doadores por WhatsApp quando o estoque de um tipo sanguíneo está CRITICO/EMERGENCIA.
--  * hemovida_convocacao: cabeçalho do disparo (snapshot do estoque, modo, template fixo, total). Sem dado pessoal.
--  * hemovida_convocacao_envio: outbox por doador (worker com FOR UPDATE SKIP LOCKED). telefone/texto (mensagem com o primeiro
--    nome) ficam só até SENT/FAILED (LGPD: apagados no fim); last_error guarda só um código (safeErrorCode), nunca o erro bruto.
--  * Permissão nova captacao.chamadas.disparar entra no módulo comercial 'captacao' (billing_modules), com guarda.
-- Aditiva, idempotente e transacional.
-- Rollback: DROP TABLE "hemovida_convocacao_envio"; DROP TABLE "hemovida_convocacao";
--   UPDATE "billing_modules" SET "permission_modules" = array_remove("permission_modules", 'captacao.chamadas.disparar') WHERE "code" = 'captacao'
--   (só depois de reverter o código).

BEGIN;
SET LOCAL lock_timeout = '15s';

CREATE TABLE IF NOT EXISTS "hemovida_convocacao" (
    "id"                   SERIAL         NOT NULL,
    "empresa_operadora_id" INTEGER        NOT NULL,
    "tipo_sanguineo"       TEXT           NOT NULL,
    "situacao_estoque"     TEXT           NOT NULL,
    "quantidade_estoque"   INTEGER        NOT NULL,
    "modo"                 TEXT           NOT NULL,
    "template"             TEXT           NOT NULL,
    "total_destinatarios"  INTEGER        NOT NULL,
    "criado_por_user_id"   INTEGER,
    "created_at"           TIMESTAMPTZ(3) NOT NULL DEFAULT now(),

    CONSTRAINT "hemovida_convocacao_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "hemovida_convocacao_tipo_sanguineo_check"
        CHECK ("tipo_sanguineo" IN ('A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-')),
    CONSTRAINT "hemovida_convocacao_situacao_estoque_check" CHECK ("situacao_estoque" IN ('CRITICO', 'EMERGENCIA')),
    CONSTRAINT "hemovida_convocacao_modo_check" CHECK ("modo" IN ('SELECIONADOS', 'TODOS')),
    CONSTRAINT "hemovida_convocacao_total_destinatarios_check" CHECK ("total_destinatarios" >= 0),
    CONSTRAINT "hemovida_convocacao_empresa_operadora_id_fkey"
        FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "hemovida_convocacao_criado_por_user_id_fkey"
        FOREIGN KEY ("criado_por_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "hemovida_convocacao_empresa_operadora_id_created_at_idx"
    ON "hemovida_convocacao"("empresa_operadora_id", "created_at" DESC);

CREATE TABLE IF NOT EXISTS "hemovida_convocacao_envio" (
    "id"                   SERIAL         NOT NULL,
    "convocacao_id"        INTEGER        NOT NULL,
    "empresa_operadora_id" INTEGER        NOT NULL,
    "registro"             TEXT           NOT NULL,
    "telefone"             TEXT,
    "texto"                TEXT,
    "status"               TEXT           NOT NULL DEFAULT 'PENDING',
    "attempts"             INTEGER        NOT NULL DEFAULT 0,
    "next_attempt_at"      TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
    "last_error"           TEXT,
    "sent_at"              TIMESTAMPTZ(3),
    "created_at"           TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
    "updated_at"           TIMESTAMPTZ(3) NOT NULL DEFAULT now(),

    CONSTRAINT "hemovida_convocacao_envio_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "hemovida_convocacao_envio_status_check" CHECK ("status" IN ('PENDING', 'SENDING', 'SENT', 'FAILED')),
    CONSTRAINT "hemovida_convocacao_envio_convocacao_id_fkey"
        FOREIGN KEY ("convocacao_id") REFERENCES "hemovida_convocacao"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "hemovida_convocacao_envio_empresa_operadora_id_fkey"
        FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "hemovida_convocacao_envio_convocacao_id_registro_key"
    ON "hemovida_convocacao_envio"("convocacao_id", "registro");
CREATE INDEX IF NOT EXISTS "hemovida_convocacao_envio_status_next_attempt_at_idx"
    ON "hemovida_convocacao_envio"("status", "next_attempt_at");
-- Nome curto: o padrão do Prisma passaria de 63 caracteres (limite do Postgres). Serve ao cooldown por doador.
CREATE INDEX IF NOT EXISTS "hemovida_conv_envio_empresa_registro_created_idx"
    ON "hemovida_convocacao_envio"("empresa_operadora_id", "registro", "created_at");
CREATE INDEX IF NOT EXISTS "hemovida_convocacao_envio_convocacao_id_idx"
    ON "hemovida_convocacao_envio"("convocacao_id");

-- Permissão nova no módulo comercial (o super-admin ainda precisa incluí-la no teto das empresas).
UPDATE "billing_modules"
   SET "permission_modules" = array_append("permission_modules", 'captacao.chamadas.disparar')
 WHERE "code" = 'captacao' AND NOT ('captacao.chamadas.disparar' = ANY("permission_modules"));

COMMIT;
