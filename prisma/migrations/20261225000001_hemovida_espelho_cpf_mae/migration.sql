-- Hemovida espelho: dados para a aptidão por tempo do agendamento público, sem consultar o legado a cada request.
--  * cpf_hash: HMAC-SHA256 (CAPTACAO_PEPPER) do CPF extraído do documento do legado; '' = conferido, sem CPF válido; NULL = ainda não
--    conferido (linha anterior a esta migration ou sync sem pepper). O CPF em claro nunca é gravado.
--  * mae_mascarada: nome da mãe MASCARADO ("M**** D* S****"); o nome completo nunca é gravado.
--  * índice por data de nascimento: a consulta do agendamento busca por nascimento exato.
-- As linhas já existentes ficam com NULL até o próximo sync (conteudo_hash passa a incluir os campos novos, então o sync as reescreve).
-- Aditiva, idempotente e transacional.
-- Rollback (manual, só depois de reverter o código): DROP INDEX "hemovida_doador_espelho_nascimento_idx";
--   ALTER TABLE "hemovida_doador_espelho" DROP COLUMN "mae_mascarada", DROP COLUMN "cpf_hash";

BEGIN;
SET LOCAL lock_timeout = '15s';

ALTER TABLE "hemovida_doador_espelho" ADD COLUMN IF NOT EXISTS "cpf_hash" TEXT;
ALTER TABLE "hemovida_doador_espelho" ADD COLUMN IF NOT EXISTS "mae_mascarada" TEXT;

CREATE INDEX IF NOT EXISTS "hemovida_doador_espelho_nascimento_idx"
    ON "hemovida_doador_espelho"("data_nascimento");

COMMIT;
