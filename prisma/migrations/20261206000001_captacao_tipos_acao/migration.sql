-- Tipos de ação editáveis da Captação: o enum fixo captacao_campanhas.action_type (7 códigos) vira cadastro (captacao_tipos_acao),
-- que a gestão cria, edita, inativa e exclui (sem campanhas). A campanha aponta para o tipo por action_type_id (FK RESTRICT).
--  * captacao_tipos_acao: nome + nome_key (UNIQUE; chave normalizada: sem acento, minúsculas, espaços colapsados) + descricao + ativo;
--  * seed dos 7 tipos legados (idempotente, ON CONFLICT (nome_key) DO NOTHING);
--  * captacao_campanhas.action_type_id: coluna nova nula -> backfill a partir de action_type (código -> nome_key; desconhecido -> 'outro')
--    -> NOT NULL. A coluna action_type e a CHECK dos 7 códigos FICAM (compat): o código segue gravado (código legado para os 7
--    tipos semeados, 'OUTRO' para os criados pela gestão);
--  * 4 ações de auditoria novas no lookup captacao_audit_actions (CREATE/UPDATE/SET_ACTIVE/DELETE_ACTION_TYPE).
-- Aditiva, idempotente e transacional (nada é dropado). Rollback: ALTER TABLE captacao_campanhas DROP COLUMN action_type_id;
-- DROP TABLE captacao_tipos_acao; DELETE das 4 ações do log e do lookup (só depois de reverter o código que as grava).

BEGIN;
SET LOCAL lock_timeout = '15s';

-- ─── Tabela ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "captacao_tipos_acao" (
    "id" SERIAL NOT NULL,
    "nome" TEXT NOT NULL,
    "nome_key" TEXT NOT NULL,
    "descricao" TEXT,
    "ativo" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "captacao_tipos_acao_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_tipos_acao_nome_key_key" ON "captacao_tipos_acao"("nome_key");
CREATE INDEX IF NOT EXISTS "captacao_tipos_acao_ativo_idx" ON "captacao_tipos_acao"("ativo");

ALTER TABLE "captacao_tipos_acao" DROP CONSTRAINT IF EXISTS "captacao_tipos_acao_len_check";
ALTER TABLE "captacao_tipos_acao" ADD CONSTRAINT "captacao_tipos_acao_len_check"
    CHECK (char_length("nome") BETWEEN 2 AND 60 AND char_length("nome_key") BETWEEN 1 AND 60
           AND ("descricao" IS NULL OR char_length("descricao") <= 300));

-- ─── Seed dos 7 tipos legados ───────────────────────────────────────────────
INSERT INTO "captacao_tipos_acao" ("nome", "nome_key", "descricao") VALUES
  ('Ação externa / móvel', 'acao externa / movel', 'A equipe vai até o local (empresa, escola, evento) com estrutura móvel.'),
  ('Mutirão', 'mutirao', 'Esforço concentrado em poucos dias, com mais vagas e equipe reforçada.'),
  ('Campanha online', 'campanha online', 'Divulgação e inscrição pela internet, levando o público para uma unidade.'),
  ('Fixa na unidade', 'fixa na unidade', 'Acontece numa unidade da instituição, junto do atendimento normal.'),
  ('Estoque crítico', 'estoque critico', 'Convocação urgente quando algum estoque está baixo.'),
  ('Data comemorativa', 'data comemorativa', 'Ligada a uma data especial do calendário.'),
  ('Outro', 'outro', 'Tipo genérico.')
ON CONFLICT ("nome_key") DO NOTHING;

-- ─── Campanha -> tipo ───────────────────────────────────────────────────────
ALTER TABLE "captacao_campanhas" ADD COLUMN IF NOT EXISTS "action_type_id" INTEGER;

UPDATE "captacao_campanhas" c
   SET "action_type_id" = t."id"
  FROM "captacao_tipos_acao" t
 WHERE c."action_type_id" IS NULL
   AND t."nome_key" = CASE c."action_type"
        WHEN 'COLETA_EXTERNA_MOVEL' THEN 'acao externa / movel'
        WHEN 'MUTIRAO' THEN 'mutirao'
        WHEN 'CAMPANHA_ONLINE' THEN 'campanha online'
        WHEN 'FIXA_NO_HEMOCENTRO' THEN 'fixa na unidade'
        WHEN 'ESTOQUE_CRITICO' THEN 'estoque critico'
        WHEN 'DATA_COMEMORATIVA' THEN 'data comemorativa'
        ELSE 'outro'
      END;

ALTER TABLE "captacao_campanhas" ALTER COLUMN "action_type_id" SET NOT NULL;

ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_action_type_id_fkey";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_action_type_id_fkey"
    FOREIGN KEY ("action_type_id") REFERENCES "captacao_tipos_acao"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX IF NOT EXISTS "captacao_campanhas_action_type_id_idx" ON "captacao_campanhas"("action_type_id");

-- ─── Ações de auditoria (lookup) ────────────────────────────────────────────
INSERT INTO "captacao_audit_actions" ("code") VALUES
  ('CREATE_ACTION_TYPE'),
  ('UPDATE_ACTION_TYPE'),
  ('SET_ACTION_TYPE_ACTIVE'),
  ('DELETE_ACTION_TYPE')
ON CONFLICT ("code") DO NOTHING;

COMMIT;
