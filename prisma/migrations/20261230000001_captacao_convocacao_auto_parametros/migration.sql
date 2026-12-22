-- Convocação automática de doadores (Captação): parâmetros da fila e de quem é chamado, POR EMPRESA (junto do DDD prioritário).
--  * tipo_alvo: EXATO (só o tipo em falta) ou COMPATIVEIS (tipos que podem doar para ele). Padrão EXATO.
--  * priorizar_frequencia / priorizar_recencia: critérios da fila (doações em 12 meses; doação mais recente). Padrão: ligados.
--  * max_destinatarios: teto de UMA convocação automática (1..500). Padrão 500.
--  * cooldown_dias: cooldown por doador desta empresa (0..365); NULL = o do servidor (HEMOVIDA_CONVOCACAO_COOLDOWN_DIAS).
-- Aditiva (só colunas com padrão), idempotente e transacional. Linhas existentes ficam com os padrões.
-- Rollback: ALTER TABLE captacao_convocacao_auto_config DROP COLUMN das 5 colunas e DROP CONSTRAINT dos 3 CHECKs (só depois de reverter o código).

BEGIN;
SET LOCAL lock_timeout = '15s';

ALTER TABLE "captacao_convocacao_auto_config" ADD COLUMN IF NOT EXISTS "tipo_alvo" TEXT NOT NULL DEFAULT 'EXATO';
ALTER TABLE "captacao_convocacao_auto_config" ADD COLUMN IF NOT EXISTS "priorizar_frequencia" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "captacao_convocacao_auto_config" ADD COLUMN IF NOT EXISTS "priorizar_recencia" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "captacao_convocacao_auto_config" ADD COLUMN IF NOT EXISTS "max_destinatarios" INTEGER NOT NULL DEFAULT 500;
ALTER TABLE "captacao_convocacao_auto_config" ADD COLUMN IF NOT EXISTS "cooldown_dias" INTEGER;

ALTER TABLE "captacao_convocacao_auto_config" DROP CONSTRAINT IF EXISTS "captacao_conv_auto_config_tipo_alvo_check";
ALTER TABLE "captacao_convocacao_auto_config" ADD CONSTRAINT "captacao_conv_auto_config_tipo_alvo_check"
    CHECK ("tipo_alvo" IN ('EXATO', 'COMPATIVEIS'));

ALTER TABLE "captacao_convocacao_auto_config" DROP CONSTRAINT IF EXISTS "captacao_conv_auto_config_max_check";
ALTER TABLE "captacao_convocacao_auto_config" ADD CONSTRAINT "captacao_conv_auto_config_max_check"
    CHECK ("max_destinatarios" BETWEEN 1 AND 500);

ALTER TABLE "captacao_convocacao_auto_config" DROP CONSTRAINT IF EXISTS "captacao_conv_auto_config_cooldown_check";
ALTER TABLE "captacao_convocacao_auto_config" ADD CONSTRAINT "captacao_conv_auto_config_cooldown_check"
    CHECK ("cooldown_dias" IS NULL OR "cooldown_dias" BETWEEN 0 AND 365);

COMMIT;
