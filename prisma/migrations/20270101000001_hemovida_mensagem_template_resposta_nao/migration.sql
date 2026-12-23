-- Hemovida: texto personalizável da resposta ao NÃO da convocação (domain/hemovidaMensagemTemplate.ts, kind respostaNao).
--  * resposta_nao_texto: preâmbulo customizável da resposta quando o doador responde NÃO; o sistema sempre completa
--    com a pergunta fixa de permanência (SIM/NÃO); null = preâmbulo padrão do código.
--  * Sem variáveis e sem URL (validação na aplicação, não no banco).
--  * CHECK de tamanho (<=1000), igual às demais colunas de texto da tabela.
-- Aditiva (coluna nullable, sem default), idempotente e transacional. Linhas existentes ficam com null (= padrão).
-- Rollback: ALTER TABLE "hemovida_mensagem_template" DROP COLUMN IF EXISTS "resposta_nao_texto"; (só depois de reverter o código; o CHECK cai junto).

BEGIN;
SET LOCAL lock_timeout = '15s';

ALTER TABLE "hemovida_mensagem_template" ADD COLUMN IF NOT EXISTS "resposta_nao_texto" TEXT;

ALTER TABLE "hemovida_mensagem_template" DROP CONSTRAINT IF EXISTS "hemovida_mensagem_template_resposta_nao_len_check";
ALTER TABLE "hemovida_mensagem_template" ADD CONSTRAINT "hemovida_mensagem_template_resposta_nao_len_check"
    CHECK (char_length("resposta_nao_texto") <= 1000);

COMMIT;
