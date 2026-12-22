-- Convocação por WhatsApp deixa de exigir estoque crítico/emergência: qualquer situação (EMERGENCIA, CRITICO, ALERTA, IDEAL,
-- DESCONHECIDA) pode disparar (decisão de quem opera; hemovidaConvocacao.podeConvocar na aplicação). Amplia o CHECK de
-- "situacao_estoque" para aceitar os 5 valores de SituacaoEstoque (domain/estoque.ts). Nenhum dado é alterado: linhas
-- existentes já tinham CRITICO/EMERGENCIA, que seguem válidas.
-- Transacional e idempotente (DROP CONSTRAINT IF EXISTS + ADD).
-- Rollback (manual, só depois de reverter o código): recriar o CHECK só com ('CRITICO', 'EMERGENCIA').

BEGIN;
SET LOCAL lock_timeout = '15s';

ALTER TABLE "hemovida_convocacao" DROP CONSTRAINT IF EXISTS "hemovida_convocacao_situacao_estoque_check";
ALTER TABLE "hemovida_convocacao" ADD CONSTRAINT "hemovida_convocacao_situacao_estoque_check"
    CHECK ("situacao_estoque" IN ('EMERGENCIA', 'CRITICO', 'ALERTA', 'IDEAL', 'DESCONHECIDA'));

COMMIT;
