-- Metas personalizadas e situações prioritárias por campanha: generalizam goal_by_blood_type / priority_blood_types.
--  * captacao_campanha_metas: meta nomeada da campanha (LISTA | SIM_NAO), com pergunta opcional no agendamento público;
--  * captacao_campanha_meta_opcoes: opções da meta (alvo numérico `meta` e flag `prioritaria`; UNIQUE por meta e nome);
--  * captacao_campanha_situacoes: situações prioritárias (resposta sempre Sim/Não);
--  * captacao_agendamento_metas: respostas do doador (opção escolhida OU situação marcada). FK RESTRICT: opção/situação com
--    resposta não é apagada (preserva o histórico). Sem dado pessoal além do vínculo com o agendamento;
--  * backfill: campanha com goal_by_blood_type ou priority_blood_types não vazios ganha a meta 'Tipo sanguíneo' (LISTA, sem pergunta,
--    8 opções). Valores > 100000 do JSON antigo (teto antigo: 1.000.000) são limitados a 100000; 0 vira "sem meta";
--  * 1 ação de auditoria nova no lookup captacao_audit_actions (UPDATE_CAMPAIGN_GOALS).
-- As colunas antigas FICAM (compat). Aditiva, idempotente e transacional.
-- Rollback: DROP TABLE captacao_agendamento_metas, captacao_campanha_meta_opcoes, captacao_campanha_metas, captacao_campanha_situacoes;
-- DELETE da ação do log e do lookup (só depois de reverter o código que a grava).

BEGIN;
SET LOCAL lock_timeout = '15s';

-- ─── Metas ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "captacao_campanha_metas" (
    "id" SERIAL NOT NULL,
    "campanha_id" INTEGER NOT NULL,
    "nome" TEXT NOT NULL,
    "tipo_resposta" TEXT NOT NULL,
    "perguntar" BOOLEAN NOT NULL DEFAULT false,
    "pergunta_texto" TEXT,
    "obrigatoria" BOOLEAN NOT NULL DEFAULT false,
    "ordem" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "captacao_campanha_metas_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "captacao_campanha_metas_campanha_id_ordem_idx" ON "captacao_campanha_metas"("campanha_id", "ordem");

ALTER TABLE "captacao_campanha_metas" DROP CONSTRAINT IF EXISTS "captacao_campanha_metas_campanha_id_fkey";
ALTER TABLE "captacao_campanha_metas" ADD CONSTRAINT "captacao_campanha_metas_campanha_id_fkey"
    FOREIGN KEY ("campanha_id") REFERENCES "captacao_campanhas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "captacao_campanha_metas" DROP CONSTRAINT IF EXISTS "captacao_campanha_metas_check";
ALTER TABLE "captacao_campanha_metas" ADD CONSTRAINT "captacao_campanha_metas_check"
    CHECK (char_length("nome") BETWEEN 1 AND 60
           AND "tipo_resposta" IN ('LISTA', 'SIM_NAO')
           AND ("pergunta_texto" IS NULL OR char_length("pergunta_texto") BETWEEN 1 AND 200)
           AND ("perguntar" = false OR "pergunta_texto" IS NOT NULL)
           AND ("obrigatoria" = false OR "perguntar" = true)
           AND "ordem" >= 0);

-- ─── Opções das metas ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "captacao_campanha_meta_opcoes" (
    "id" SERIAL NOT NULL,
    "meta_id" INTEGER NOT NULL,
    "nome" TEXT NOT NULL,
    "meta" INTEGER,
    "prioritaria" BOOLEAN NOT NULL DEFAULT false,
    "ordem" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "captacao_campanha_meta_opcoes_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_campanha_meta_opcoes_meta_id_nome_key" ON "captacao_campanha_meta_opcoes"("meta_id", "nome");
-- Alvo da FK composta das respostas (a opção só pode ser respondida junto da sua própria meta).
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_campanha_meta_opcoes_id_meta_id_key" ON "captacao_campanha_meta_opcoes"("id", "meta_id");

ALTER TABLE "captacao_campanha_meta_opcoes" DROP CONSTRAINT IF EXISTS "captacao_campanha_meta_opcoes_meta_id_fkey";
ALTER TABLE "captacao_campanha_meta_opcoes" ADD CONSTRAINT "captacao_campanha_meta_opcoes_meta_id_fkey"
    FOREIGN KEY ("meta_id") REFERENCES "captacao_campanha_metas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "captacao_campanha_meta_opcoes" DROP CONSTRAINT IF EXISTS "captacao_campanha_meta_opcoes_check";
ALTER TABLE "captacao_campanha_meta_opcoes" ADD CONSTRAINT "captacao_campanha_meta_opcoes_check"
    CHECK (char_length("nome") BETWEEN 1 AND 60
           AND ("meta" IS NULL OR "meta" BETWEEN 1 AND 100000)
           AND "ordem" >= 0);

-- ─── Situações prioritárias ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "captacao_campanha_situacoes" (
    "id" SERIAL NOT NULL,
    "campanha_id" INTEGER NOT NULL,
    "nome" TEXT NOT NULL,
    "meta" INTEGER,
    "perguntar" BOOLEAN NOT NULL DEFAULT false,
    "pergunta_texto" TEXT,
    "ordem" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "captacao_campanha_situacoes_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "captacao_campanha_situacoes_campanha_id_ordem_idx" ON "captacao_campanha_situacoes"("campanha_id", "ordem");

ALTER TABLE "captacao_campanha_situacoes" DROP CONSTRAINT IF EXISTS "captacao_campanha_situacoes_campanha_id_fkey";
ALTER TABLE "captacao_campanha_situacoes" ADD CONSTRAINT "captacao_campanha_situacoes_campanha_id_fkey"
    FOREIGN KEY ("campanha_id") REFERENCES "captacao_campanhas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "captacao_campanha_situacoes" DROP CONSTRAINT IF EXISTS "captacao_campanha_situacoes_check";
ALTER TABLE "captacao_campanha_situacoes" ADD CONSTRAINT "captacao_campanha_situacoes_check"
    CHECK (char_length("nome") BETWEEN 1 AND 80
           AND ("meta" IS NULL OR "meta" BETWEEN 1 AND 100000)
           AND ("pergunta_texto" IS NULL OR char_length("pergunta_texto") BETWEEN 1 AND 200)
           AND ("perguntar" = false OR "pergunta_texto" IS NOT NULL)
           AND "ordem" >= 0);

-- ─── Respostas do agendamento ───────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "captacao_agendamento_metas" (
    "id" SERIAL NOT NULL,
    "agendamento_id" INTEGER NOT NULL,
    "meta_id" INTEGER,
    "meta_opcao_id" INTEGER,
    "situacao_id" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "captacao_agendamento_metas_pkey" PRIMARY KEY ("id")
);
-- No máximo uma opção por meta e uma marcação por situação, por agendamento.
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_agendamento_metas_meta_key" ON "captacao_agendamento_metas"("agendamento_id", "meta_id") WHERE meta_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_agendamento_metas_situacao_key" ON "captacao_agendamento_metas"("agendamento_id", "situacao_id") WHERE situacao_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS "captacao_agendamento_metas_meta_opcao_id_idx" ON "captacao_agendamento_metas"("meta_opcao_id");
CREATE INDEX IF NOT EXISTS "captacao_agendamento_metas_situacao_id_idx" ON "captacao_agendamento_metas"("situacao_id");

ALTER TABLE "captacao_agendamento_metas" DROP CONSTRAINT IF EXISTS "captacao_agendamento_metas_agendamento_id_fkey";
ALTER TABLE "captacao_agendamento_metas" ADD CONSTRAINT "captacao_agendamento_metas_agendamento_id_fkey"
    FOREIGN KEY ("agendamento_id") REFERENCES "captacao_agendamentos"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "captacao_agendamento_metas" DROP CONSTRAINT IF EXISTS "captacao_agendamento_metas_meta_opcao_id_meta_id_fkey";
ALTER TABLE "captacao_agendamento_metas" ADD CONSTRAINT "captacao_agendamento_metas_meta_opcao_id_meta_id_fkey"
    FOREIGN KEY ("meta_opcao_id", "meta_id") REFERENCES "captacao_campanha_meta_opcoes"("id", "meta_id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "captacao_agendamento_metas" DROP CONSTRAINT IF EXISTS "captacao_agendamento_metas_situacao_id_fkey";
ALTER TABLE "captacao_agendamento_metas" ADD CONSTRAINT "captacao_agendamento_metas_situacao_id_fkey"
    FOREIGN KEY ("situacao_id") REFERENCES "captacao_campanha_situacoes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Cada linha é OU uma opção de meta (meta_id + meta_opcao_id) OU uma situação.
ALTER TABLE "captacao_agendamento_metas" DROP CONSTRAINT IF EXISTS "captacao_agendamento_metas_check";
ALTER TABLE "captacao_agendamento_metas" ADD CONSTRAINT "captacao_agendamento_metas_check"
    CHECK (("meta_id" IS NOT NULL AND "meta_opcao_id" IS NOT NULL AND "situacao_id" IS NULL)
        OR ("meta_id" IS NULL AND "meta_opcao_id" IS NULL AND "situacao_id" IS NOT NULL));

-- ─── Backfill: tipo sanguíneo -> meta 'Tipo sanguíneo' ──────────────────────
INSERT INTO "captacao_campanha_metas" ("campanha_id", "nome", "tipo_resposta", "perguntar", "obrigatoria", "ordem")
SELECT c."id", 'Tipo sanguíneo', 'LISTA', false, false, 0
  FROM "captacao_campanhas" c
 WHERE ((c."goal_by_blood_type" IS NOT NULL AND c."goal_by_blood_type" <> '{}'::jsonb) OR cardinality(c."priority_blood_types") > 0)
   AND NOT EXISTS (SELECT 1 FROM "captacao_campanha_metas" m WHERE m."campanha_id" = c."id" AND m."nome" = 'Tipo sanguíneo');

-- Só preenche meta 'Tipo sanguíneo' ainda sem opções (re-execução e meta criada à mão não duplicam).
INSERT INTO "captacao_campanha_meta_opcoes" ("meta_id", "nome", "meta", "prioritaria", "ordem")
SELECT m."id",
       t."nome",
       CASE WHEN (c."goal_by_blood_type" ->> t."nome") ~ '^[0-9]{1,9}$' AND (c."goal_by_blood_type" ->> t."nome")::bigint >= 1
            THEN LEAST((c."goal_by_blood_type" ->> t."nome")::bigint, 100000)::integer END,
       t."nome" = ANY (c."priority_blood_types"),
       t."ordem"
  FROM "captacao_campanha_metas" m
  JOIN "captacao_campanhas" c ON c."id" = m."campanha_id"
 CROSS JOIN (VALUES ('A+', 0), ('A-', 1), ('B+', 2), ('B-', 3), ('AB+', 4), ('AB-', 5), ('O+', 6), ('O-', 7)) AS t("nome", "ordem")
 WHERE m."nome" = 'Tipo sanguíneo'
   AND m."tipo_resposta" = 'LISTA'
   AND NOT EXISTS (SELECT 1 FROM "captacao_campanha_meta_opcoes" o WHERE o."meta_id" = m."id")
ON CONFLICT ("meta_id", "nome") DO NOTHING;

-- ─── Ação de auditoria (lookup) ─────────────────────────────────────────────
INSERT INTO "captacao_audit_actions" ("code") VALUES
  ('UPDATE_CAMPAIGN_GOALS')
ON CONFLICT ("code") DO NOTHING;

COMMIT;
