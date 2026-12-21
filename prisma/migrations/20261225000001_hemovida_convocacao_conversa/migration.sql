-- Hemovida: conversa da convocação por WhatsApp (respostas do doador via webhook da Evolution API), bloqueio de contato e agenda.
--  * hemovida_bloqueio_contato: bloqueio GLOBAL por telefone (sem empresa_operadora_id: quem pediu para parar não recebe de
--    nenhuma empresa). telefone_chave = chaveCanonicaWhatsapp (55 + DDD + últimos 8 dígitos; chave_versao = versão do algoritmo).
--    Minimização (LGPD): só a chave, o motivo e a data; nada de nome/registro.
--  * hemovida_whatsapp_inbox: deduplicação das mensagens recebidas (mensagem_hash UNIQUE; sem o texto nem o telefone).
--  * hemovida_convocacao_conversa: máquina de estados da conversa (domain/convocacaoConversa.ts), uma por envio de CONVOCACAO.
--    No máximo UMA conversa aberta (AGUARDANDO_RESPOSTA ou RECUSADA/PENDENTE) por telefone_chave (índice único parcial).
--    permanencia só existe quando estado = RECUSADA (CHECK). link_token_hash = só o hash do token do link de agendamento.
--  * hemovida_convocacao_envio: passa a guardar também as respostas automáticas (tipo != CONVOCACAO), ligadas à conversa e à
--    mensagem recebida que as originou; o UNIQUE (convocacao_id, registro) vira parcial (só tipo = CONVOCACAO) e o status ganha CANCELED
--    (pendentes cancelados quando o contato é bloqueado).
--  * hemovida_convocacao / captacao_convocacao_auto_config: agenda_id (nullable: o legado fica NULL; a aplicação exige no código novo).
--    FK SET NULL: excluir a agenda não apaga o histórico da convocação nem a configuração (que volta a exigir uma agenda).
-- Nomes de índice/constraint explícitos (<= 63 caracteres), iguais aos `map:` do schema.prisma.
-- Aditiva, idempotente e transacional (o único DROP é do índice único total, recriado como parcial no mesmo passo).
-- Rollback (manual, só depois de reverter o código):
--   DELETE FROM "hemovida_convocacao_envio" WHERE "tipo" <> 'CONVOCACAO';
--   UPDATE "hemovida_convocacao_envio" SET "status" = 'FAILED' WHERE "status" = 'CANCELED';
--   DROP INDEX "hemovida_conv_envio_convocacao_registro_key";
--   CREATE UNIQUE INDEX "hemovida_convocacao_envio_convocacao_id_registro_key" ON "hemovida_convocacao_envio"("convocacao_id", "registro");
--   ALTER TABLE "hemovida_convocacao_envio" DROP CONSTRAINT "hemovida_convocacao_envio_status_check",
--     ADD CONSTRAINT "hemovida_convocacao_envio_status_check" CHECK ("status" IN ('PENDING', 'SENDING', 'SENT', 'FAILED'));
--   ALTER TABLE "hemovida_convocacao_envio" DROP COLUMN "tipo", DROP COLUMN "telefone_chave", DROP COLUMN "conversa_id", DROP COLUMN "origem_inbound_id";
--   ALTER TABLE "hemovida_convocacao" DROP COLUMN "agenda_id"; ALTER TABLE "captacao_convocacao_auto_config" DROP COLUMN "agenda_id";
--   DROP TABLE "hemovida_convocacao_conversa"; DROP TABLE "hemovida_whatsapp_inbox"; DROP TABLE "hemovida_bloqueio_contato";

BEGIN;
SET LOCAL lock_timeout = '15s';

-- ---------------------------------------------------------------- bloqueio global de contato
CREATE TABLE IF NOT EXISTS "hemovida_bloqueio_contato" (
    "telefone_chave" TEXT           NOT NULL,
    "chave_versao"   SMALLINT       NOT NULL,
    "motivo"         TEXT           NOT NULL,
    "created_at"     TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    -- PK = UNIQUE(telefone_chave): um bloqueio por telefone.
    CONSTRAINT "hemovida_bloqueio_contato_pkey" PRIMARY KEY ("telefone_chave"),
    CONSTRAINT "hemovida_bloqueio_contato_motivo_check" CHECK ("motivo" IN ('PARAR', 'RECUSA', 'MANUAL'))
);

-- ---------------------------------------------------------------- inbox (dedupe das mensagens recebidas)
CREATE TABLE IF NOT EXISTS "hemovida_whatsapp_inbox" (
    "id"            BIGSERIAL      NOT NULL,
    "mensagem_hash" TEXT           NOT NULL,
    "resultado"     TEXT           NOT NULL,
    "recebida_em"   TIMESTAMPTZ(3) NOT NULL,
    "created_at"    TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hemovida_whatsapp_inbox_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "hemovida_whatsapp_inbox_resultado_check" CHECK ("resultado" IN ('PROCESSADO', 'IGNORADO'))
);

CREATE UNIQUE INDEX IF NOT EXISTS "hemovida_whatsapp_inbox_mensagem_hash_key"
    ON "hemovida_whatsapp_inbox"("mensagem_hash");

-- ---------------------------------------------------------------- conversa
CREATE TABLE IF NOT EXISTS "hemovida_convocacao_conversa" (
    "id"                   SERIAL         NOT NULL,
    "empresa_operadora_id" INTEGER        NOT NULL,
    "convocacao_id"        INTEGER        NOT NULL,
    "envio_id"             INTEGER        NOT NULL,
    "registro"             TEXT           NOT NULL,
    "telefone_chave"       TEXT           NOT NULL,
    "chave_versao"         SMALLINT       NOT NULL,
    "estado"               TEXT           NOT NULL DEFAULT 'AGUARDANDO_RESPOSTA',
    "permanencia"          TEXT,
    "reformulacoes"        SMALLINT       NOT NULL DEFAULT 0,
    "expira_em"            TIMESTAMPTZ(3) NOT NULL,
    "respondida_em"        TIMESTAMPTZ(3),
    "encerrada_em"         TIMESTAMPTZ(3),
    "link_token_hash"      TEXT,
    "link_expira_em"       TIMESTAMPTZ(3),
    "link_usado_em"        TIMESTAMPTZ(3),
    "created_at"           TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at"           TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hemovida_convocacao_conversa_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "hemovida_conv_conversa_estado_check"
        CHECK ("estado" IN ('AGUARDANDO_RESPOSTA', 'CONFIRMADA', 'RECUSADA', 'BLOQUEADA', 'EXPIRADA', 'SUBSTITUIDA')),
    -- permanência só (e sempre) quando RECUSADA. O IS NOT NULL é necessário: NULL IN (...) dá NULL e o CHECK aceitaria.
    CONSTRAINT "hemovida_conv_conversa_permanencia_check"
        CHECK (("estado" = 'RECUSADA' AND "permanencia" IS NOT NULL AND "permanencia" IN ('PENDENTE', 'MANTIDO', 'EXPIRADO'))
            OR ("estado" <> 'RECUSADA' AND "permanencia" IS NULL)),
    CONSTRAINT "hemovida_conv_conversa_reformulacoes_check" CHECK ("reformulacoes" >= 0),
    CONSTRAINT "hemovida_conv_conversa_empresa_operadora_id_fkey"
        FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "hemovida_conv_conversa_convocacao_id_fkey"
        FOREIGN KEY ("convocacao_id") REFERENCES "hemovida_convocacao"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "hemovida_conv_conversa_envio_id_fkey"
        FOREIGN KEY ("envio_id") REFERENCES "hemovida_convocacao_envio"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "hemovida_conv_conversa_envio_id_key"
    ON "hemovida_convocacao_conversa"("envio_id");
-- No máximo uma conversa ABERTA por telefone (a resposta recebida casa com ela sem ambiguidade).
CREATE UNIQUE INDEX IF NOT EXISTS "hemovida_conv_conversa_aberta_telefone_key"
    ON "hemovida_convocacao_conversa"("telefone_chave")
    WHERE ("estado" = 'AGUARDANDO_RESPOSTA' OR ("estado" = 'RECUSADA' AND "permanencia" = 'PENDENTE'));
CREATE UNIQUE INDEX IF NOT EXISTS "hemovida_conv_conversa_link_token_hash_key"
    ON "hemovida_convocacao_conversa"("link_token_hash");
CREATE INDEX IF NOT EXISTS "hemovida_conv_conversa_convocacao_id_idx"
    ON "hemovida_convocacao_conversa"("convocacao_id");
CREATE INDEX IF NOT EXISTS "hemovida_conv_conversa_empresa_created_idx"
    ON "hemovida_convocacao_conversa"("empresa_operadora_id", "created_at" DESC);

-- ---------------------------------------------------------------- envio: tipo, conversa e mensagem de origem
ALTER TABLE "hemovida_convocacao_envio" ADD COLUMN IF NOT EXISTS "tipo" TEXT NOT NULL DEFAULT 'CONVOCACAO';
ALTER TABLE "hemovida_convocacao_envio" ADD COLUMN IF NOT EXISTS "telefone_chave" TEXT;
ALTER TABLE "hemovida_convocacao_envio" ADD COLUMN IF NOT EXISTS "conversa_id" INTEGER;
ALTER TABLE "hemovida_convocacao_envio" ADD COLUMN IF NOT EXISTS "origem_inbound_id" BIGINT;

ALTER TABLE "hemovida_convocacao_envio" DROP CONSTRAINT IF EXISTS "hemovida_convocacao_envio_tipo_check";
ALTER TABLE "hemovida_convocacao_envio" ADD CONSTRAINT "hemovida_convocacao_envio_tipo_check"
    CHECK ("tipo" IN ('CONVOCACAO', 'RESPOSTA_SIM', 'RESPOSTA_SIM_SEM_AGENDA', 'RESPOSTA_NAO', 'PERMANENCIA_MANTIDA', 'REFORMULE', 'CONFIRMA_BLOQUEIO'));

ALTER TABLE "hemovida_convocacao_envio" DROP CONSTRAINT IF EXISTS "hemovida_convocacao_envio_status_check";
ALTER TABLE "hemovida_convocacao_envio" ADD CONSTRAINT "hemovida_convocacao_envio_status_check"
    CHECK ("status" IN ('PENDING', 'SENDING', 'SENT', 'FAILED', 'CANCELED'));

ALTER TABLE "hemovida_convocacao_envio" DROP CONSTRAINT IF EXISTS "hemovida_conv_envio_conversa_id_fkey";
ALTER TABLE "hemovida_convocacao_envio" ADD CONSTRAINT "hemovida_conv_envio_conversa_id_fkey"
    FOREIGN KEY ("conversa_id") REFERENCES "hemovida_convocacao_conversa"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "hemovida_convocacao_envio" DROP CONSTRAINT IF EXISTS "hemovida_conv_envio_origem_inbound_id_fkey";
ALTER TABLE "hemovida_convocacao_envio" ADD CONSTRAINT "hemovida_conv_envio_origem_inbound_id_fkey"
    FOREIGN KEY ("origem_inbound_id") REFERENCES "hemovida_whatsapp_inbox"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- O UNIQUE (convocacao_id, registro) era um índice único (migration 20261221000001), não uma constraint: vale só para a convocação
-- em si (as respostas automáticas repetem convocacao_id + registro).
DROP INDEX IF EXISTS "hemovida_convocacao_envio_convocacao_id_registro_key";
CREATE UNIQUE INDEX IF NOT EXISTS "hemovida_conv_envio_convocacao_registro_key"
    ON "hemovida_convocacao_envio"("convocacao_id", "registro")
    WHERE ("tipo" = 'CONVOCACAO');
CREATE INDEX IF NOT EXISTS "hemovida_conv_envio_conversa_id_idx"
    ON "hemovida_convocacao_envio"("conversa_id");
CREATE INDEX IF NOT EXISTS "hemovida_conv_envio_origem_inbound_id_idx"
    ON "hemovida_convocacao_envio"("origem_inbound_id");

-- ---------------------------------------------------------------- agenda da convocação e da convocação automática
ALTER TABLE "hemovida_convocacao" ADD COLUMN IF NOT EXISTS "agenda_id" INTEGER;
ALTER TABLE "hemovida_convocacao" DROP CONSTRAINT IF EXISTS "hemovida_convocacao_agenda_id_fkey";
ALTER TABLE "hemovida_convocacao" ADD CONSTRAINT "hemovida_convocacao_agenda_id_fkey"
    FOREIGN KEY ("agenda_id") REFERENCES "captacao_agendas"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX IF NOT EXISTS "hemovida_convocacao_agenda_id_idx"
    ON "hemovida_convocacao"("agenda_id");

ALTER TABLE "captacao_convocacao_auto_config" ADD COLUMN IF NOT EXISTS "agenda_id" INTEGER;
ALTER TABLE "captacao_convocacao_auto_config" DROP CONSTRAINT IF EXISTS "captacao_conv_auto_config_agenda_id_fkey";
ALTER TABLE "captacao_convocacao_auto_config" ADD CONSTRAINT "captacao_conv_auto_config_agenda_id_fkey"
    FOREIGN KEY ("agenda_id") REFERENCES "captacao_agendas"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX IF NOT EXISTS "captacao_conv_auto_config_agenda_id_idx"
    ON "captacao_convocacao_auto_config"("agenda_id");

COMMIT;
