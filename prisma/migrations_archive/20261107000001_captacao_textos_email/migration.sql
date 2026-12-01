-- Captação: textos de e-mail parametrizáveis por agenda (pedido de confirmação e confirmado).
-- ADITIVA e idempotente (ADD COLUMN IF NOT EXISTS; CHECKs recriadas com DROP ... IF EXISTS). Não edita migrations
-- anteriores. Colunas NULL = texto padrão: nenhuma agenda muda de comportamento. APLICAR ANTES do código novo
-- (o código lê/grava as colunas).
--   confirm_request_subject/body: e-mail de pedido de confirmação (variáveis {agenda} {data_hora} {prazo} {link})
--   confirmed_subject/body: e-mail de agendamento confirmado (variáveis {nome} {agenda} {data_hora} {link})
-- Limites: assunto <= 150; corpo do pedido (confirm_request_body) <= 1000; corpo do confirmado <= 5000 caracteres.
-- Reversão (manual, se preciso): DROP das 4 CHECKs abaixo e, só então, DROP COLUMN das quatro colunas.

ALTER TABLE "captacao_agendas" ADD COLUMN IF NOT EXISTS "confirm_request_subject" TEXT;
ALTER TABLE "captacao_agendas" ADD COLUMN IF NOT EXISTS "confirm_request_body" TEXT;
ALTER TABLE "captacao_agendas" ADD COLUMN IF NOT EXISTS "confirmed_subject" TEXT;
ALTER TABLE "captacao_agendas" ADD COLUMN IF NOT EXISTS "confirmed_body" TEXT;

ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_confirm_request_subject_len_check";
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_confirm_request_subject_len_check"
    CHECK ("confirm_request_subject" IS NULL OR char_length("confirm_request_subject") <= 150);

ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_confirm_request_body_len_check";
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_confirm_request_body_len_check"
    CHECK ("confirm_request_body" IS NULL OR char_length("confirm_request_body") <= 1000);

ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_confirmed_subject_len_check";
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_confirmed_subject_len_check"
    CHECK ("confirmed_subject" IS NULL OR char_length("confirmed_subject") <= 150);

ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_confirmed_body_len_check";
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_confirmed_body_len_check"
    CHECK ("confirmed_body" IS NULL OR char_length("confirmed_body") <= 5000);
