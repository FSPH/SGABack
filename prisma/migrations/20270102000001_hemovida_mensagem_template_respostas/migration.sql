-- Hemovida: mais três respostas automáticas da conversa de convocação personalizáveis por empresa
-- (domain/hemovidaMensagemTemplate.ts, kinds respostaSimSemAgenda, permanenciaMantida e confirmaBloqueio).
--  * resposta_sim_sem_agenda_texto: resposta ao SIM quando a agenda da convocação não está disponível (variável opcional {link} =
--    vitrine geral de agendas); só é usada quando há vitrine configurada.
--  * permanencia_mantida_texto / confirma_bloqueio_texto: só o PREÂMBULO; o sistema sempre acrescenta o sufixo fixo (instrução do
--    PARAR / aviso do bloqueio). Sem variáveis, sem URL e sem palavra de comando (validação na aplicação, não no banco).
--  * null = texto padrão do código. CHECK de tamanho (<=1000), igual às demais colunas de texto da tabela.
-- Aditiva (colunas nullable, sem default), idempotente e transacional. Linhas existentes ficam com null (= padrão).
-- Rollback (só depois de reverter o código; os CHECKs caem junto):
--   ALTER TABLE "hemovida_mensagem_template" DROP COLUMN IF EXISTS "resposta_sim_sem_agenda_texto";
--   ALTER TABLE "hemovida_mensagem_template" DROP COLUMN IF EXISTS "permanencia_mantida_texto";
--   ALTER TABLE "hemovida_mensagem_template" DROP COLUMN IF EXISTS "confirma_bloqueio_texto";

BEGIN;
SET LOCAL lock_timeout = '15s';

ALTER TABLE "hemovida_mensagem_template" ADD COLUMN IF NOT EXISTS "resposta_sim_sem_agenda_texto" TEXT;
ALTER TABLE "hemovida_mensagem_template" ADD COLUMN IF NOT EXISTS "permanencia_mantida_texto" TEXT;
ALTER TABLE "hemovida_mensagem_template" ADD COLUMN IF NOT EXISTS "confirma_bloqueio_texto" TEXT;

ALTER TABLE "hemovida_mensagem_template" DROP CONSTRAINT IF EXISTS "hemovida_mensagem_template_resposta_sim_sem_agenda_len_check";
ALTER TABLE "hemovida_mensagem_template" ADD CONSTRAINT "hemovida_mensagem_template_resposta_sim_sem_agenda_len_check"
    CHECK (char_length("resposta_sim_sem_agenda_texto") <= 1000);

ALTER TABLE "hemovida_mensagem_template" DROP CONSTRAINT IF EXISTS "hemovida_mensagem_template_permanencia_mantida_len_check";
ALTER TABLE "hemovida_mensagem_template" ADD CONSTRAINT "hemovida_mensagem_template_permanencia_mantida_len_check"
    CHECK (char_length("permanencia_mantida_texto") <= 1000);

ALTER TABLE "hemovida_mensagem_template" DROP CONSTRAINT IF EXISTS "hemovida_mensagem_template_confirma_bloqueio_len_check";
ALTER TABLE "hemovida_mensagem_template" ADD CONSTRAINT "hemovida_mensagem_template_confirma_bloqueio_len_check"
    CHECK (char_length("confirma_bloqueio_texto") <= 1000);

COMMIT;
