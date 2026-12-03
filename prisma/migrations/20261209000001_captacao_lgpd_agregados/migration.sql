-- LGPD das metas da campanha + convite (achados das revisoes de LGPD/seguranca dos commits 5b44618, f9cc29d, 9698902).
--  * captacao_campanha_meta_contagem: contadores AGREGADOS por campanha e (opcao de meta | situacao). Na anonimizacao de um
--    agendamento COMPARECEU (retencao automatica) a resposta as metas e somada aqui e a linha de captacao_agendamento_metas e
--    APAGADA: nao sobra vinculo agendamento <-> resposta. FKs NO ACTION: opcao/situacao com contador > 0 nao e apagada
--    diretamente (historico), mas sai junto com a campanha/meta (cascata). CHECK: exatamente um alvo e qtd >= 0;
--    UNIQUE parcial por alvo (o incremento e um UPSERT atomico);
--  * captacao_agendamento_metas.created_at: o instante exato da resposta (quase-identificador) deixa de ser gravado; o default
--    passa a ser o DIA (UTC) e as linhas existentes sao truncadas ao dia;
--  * captacao_email_outbox.campanha_id: liga o e-mail CAMPAIGN_INVITE a campanha (FK SET NULL), para limpar o corpo (que leva o
--    token) quando o convite e trocado ou o publico muda, e para a varredura de TTL curto do convite;
--  * 1 acao de auditoria nova no lookup captacao_audit_actions (CREATE_CAMPAIGN_INVITE: convite criado no primeiro acesso).
-- Aditiva (nada e dropado), idempotente e transacional. Sem backfill dos contadores (nao ha linha anonimizada com resposta antes).
-- Rollback: DROP TABLE captacao_campanha_meta_contagem; ALTER TABLE captacao_email_outbox DROP COLUMN campanha_id;
-- ALTER TABLE captacao_agendamento_metas ALTER COLUMN created_at SET DEFAULT CURRENT_TIMESTAMP;
-- DELETE da acao no log e no lookup (so depois de reverter o codigo que a grava).

BEGIN;
SET LOCAL lock_timeout = '15s';

-- ─── Contadores agregados ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "captacao_campanha_meta_contagem" (
    "id" SERIAL NOT NULL,
    "campanha_id" INTEGER NOT NULL,
    "meta_opcao_id" INTEGER,
    "situacao_id" INTEGER,
    "qtd" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "captacao_campanha_meta_contagem_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_campanha_meta_contagem_opcao_key" ON "captacao_campanha_meta_contagem"("campanha_id", "meta_opcao_id") WHERE meta_opcao_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_campanha_meta_contagem_situacao_key" ON "captacao_campanha_meta_contagem"("campanha_id", "situacao_id") WHERE situacao_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS "captacao_campanha_meta_contagem_meta_opcao_id_idx" ON "captacao_campanha_meta_contagem"("meta_opcao_id");
CREATE INDEX IF NOT EXISTS "captacao_campanha_meta_contagem_situacao_id_idx" ON "captacao_campanha_meta_contagem"("situacao_id");

ALTER TABLE "captacao_campanha_meta_contagem" DROP CONSTRAINT IF EXISTS "captacao_campanha_meta_contagem_campanha_id_fkey";
ALTER TABLE "captacao_campanha_meta_contagem" ADD CONSTRAINT "captacao_campanha_meta_contagem_campanha_id_fkey"
    FOREIGN KEY ("campanha_id") REFERENCES "captacao_campanhas"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "captacao_campanha_meta_contagem" DROP CONSTRAINT IF EXISTS "captacao_campanha_meta_contagem_meta_opcao_id_fkey";
ALTER TABLE "captacao_campanha_meta_contagem" ADD CONSTRAINT "captacao_campanha_meta_contagem_meta_opcao_id_fkey"
    FOREIGN KEY ("meta_opcao_id") REFERENCES "captacao_campanha_meta_opcoes"("id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "captacao_campanha_meta_contagem" DROP CONSTRAINT IF EXISTS "captacao_campanha_meta_contagem_situacao_id_fkey";
ALTER TABLE "captacao_campanha_meta_contagem" ADD CONSTRAINT "captacao_campanha_meta_contagem_situacao_id_fkey"
    FOREIGN KEY ("situacao_id") REFERENCES "captacao_campanha_situacoes"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- Exatamente um alvo (opcao OU situacao) e contagem nao negativa.
ALTER TABLE "captacao_campanha_meta_contagem" DROP CONSTRAINT IF EXISTS "captacao_campanha_meta_contagem_check";
ALTER TABLE "captacao_campanha_meta_contagem" ADD CONSTRAINT "captacao_campanha_meta_contagem_check"
    CHECK (("meta_opcao_id" IS NOT NULL AND "situacao_id" IS NULL OR "meta_opcao_id" IS NULL AND "situacao_id" IS NOT NULL)
       AND "qtd" >= 0);

-- ─── Resposta: sem o instante exato ─────────────────────────────────────────
ALTER TABLE "captacao_agendamento_metas" ALTER COLUMN "created_at" SET DEFAULT (date_trunc('day'::text, (now() AT TIME ZONE 'UTC'::text)) AT TIME ZONE 'UTC'::text);
UPDATE "captacao_agendamento_metas"
   SET "created_at" = date_trunc('day', "created_at" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
 WHERE "created_at" <> date_trunc('day', "created_at" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';

-- ─── Outbox: e-mail do convite liga a campanha ──────────────────────────────
ALTER TABLE "captacao_email_outbox" ADD COLUMN IF NOT EXISTS "campanha_id" INTEGER;
CREATE INDEX IF NOT EXISTS "captacao_email_outbox_campanha_id_idx" ON "captacao_email_outbox"("campanha_id");
ALTER TABLE "captacao_email_outbox" DROP CONSTRAINT IF EXISTS "captacao_email_outbox_campanha_id_fkey";
ALTER TABLE "captacao_email_outbox" ADD CONSTRAINT "captacao_email_outbox_campanha_id_fkey"
    FOREIGN KEY ("campanha_id") REFERENCES "captacao_campanhas"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ─── Ação de auditoria (lookup) ─────────────────────────────────────────────
INSERT INTO "captacao_audit_actions" ("code") VALUES
  ('CREATE_CAMPAIGN_INVITE')
ON CONFLICT ("code") DO NOTHING;

COMMIT;
