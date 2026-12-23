-- Hemovida: novo tipo de resposta automática REFORMULE_PERMANENCIA (domain/convocacaoConversa.ts, TIPOS_ENVIO).
--  * Enviado quando o doador responde algo não reconhecido à pergunta de permanência (conversa RECUSADA/PENDENTE): o pedido de
--    reformular passa a falar de continuar recebendo convocações, não de doar (REFORMULE segue para a convocação em si).
--  * Recria o CHECK de hemovida_convocacao_envio.tipo com a lista completa, na ordem de TIPOS_ENVIO.
-- Só troca o CHECK (o novo aceita tudo o que o antigo aceitava), idempotente e transacional.
-- Rollback (manual, só depois de reverter o código): as linhas REFORMULE_PERMANENCIA já gravadas violariam o CHECK antigo, então
-- precisam ser reclassificadas antes de recriá-lo:
--   UPDATE "hemovida_convocacao_envio" SET "tipo" = 'REFORMULE' WHERE "tipo" = 'REFORMULE_PERMANENCIA';
--   ALTER TABLE "hemovida_convocacao_envio" DROP CONSTRAINT IF EXISTS "hemovida_convocacao_envio_tipo_check";
--   ALTER TABLE "hemovida_convocacao_envio" ADD CONSTRAINT "hemovida_convocacao_envio_tipo_check"
--     CHECK ("tipo" IN ('CONVOCACAO', 'RESPOSTA_SIM', 'RESPOSTA_SIM_SEM_AGENDA', 'RESPOSTA_NAO', 'PERMANENCIA_MANTIDA', 'REFORMULE', 'CONFIRMA_BLOQUEIO'));

BEGIN;
SET LOCAL lock_timeout = '15s';

ALTER TABLE "hemovida_convocacao_envio" DROP CONSTRAINT IF EXISTS "hemovida_convocacao_envio_tipo_check";
ALTER TABLE "hemovida_convocacao_envio" ADD CONSTRAINT "hemovida_convocacao_envio_tipo_check"
    CHECK ("tipo" IN ('CONVOCACAO', 'RESPOSTA_SIM', 'RESPOSTA_SIM_SEM_AGENDA', 'RESPOSTA_NAO', 'PERMANENCIA_MANTIDA', 'REFORMULE', 'REFORMULE_PERMANENCIA', 'CONFIRMA_BLOQUEIO'));

COMMIT;
