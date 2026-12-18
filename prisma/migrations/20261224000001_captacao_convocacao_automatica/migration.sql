-- Convocação automática de doadores por WhatsApp (Captação): liga/desliga e DDD prioritário pela tela, POR EMPRESA.
--  * captacao_convocacao_auto_config: uma linha por empresa (sem linha = desligada, DDD 79). Nenhum segredo: a Evolution fica no env.
--  * auditoria: 1 ação nova no lookup captacao_audit_actions.
-- Nomes de índice/constraint explícitos (<= 63 caracteres), iguais aos `map:` do schema.prisma.
-- Aditiva, idempotente e transacional.
-- Rollback: DROP TABLE captacao_convocacao_auto_config e DELETE da ação no lookup (só depois de reverter o código).

BEGIN;
SET LOCAL lock_timeout = '15s';

CREATE TABLE IF NOT EXISTS "captacao_convocacao_auto_config" (
    "id" SERIAL NOT NULL,
    "empresa_operadora_id" INTEGER NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "ddd_prioritario" TEXT NOT NULL DEFAULT '79',
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_by" INTEGER,
    CONSTRAINT "captacao_convocacao_auto_config_pkey" PRIMARY KEY ("id")
);

-- Tenant: FK para a empresa (RESTRICT), sem DEFAULT (toda escrita informa a empresa).
ALTER TABLE "captacao_convocacao_auto_config" DROP CONSTRAINT IF EXISTS "captacao_convocacao_auto_config_empresa_operadora_id_fkey";
ALTER TABLE "captacao_convocacao_auto_config" ADD CONSTRAINT "captacao_convocacao_auto_config_empresa_operadora_id_fkey"
    FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE UNIQUE INDEX IF NOT EXISTS "captacao_conv_auto_config_empresa_key" ON "captacao_convocacao_auto_config"("empresa_operadora_id");

-- Domínio do DDD: vazio (sem prioridade) ou 2 dígitos 11..99 (o zod valida antes; o banco é a última barreira).
ALTER TABLE "captacao_convocacao_auto_config" DROP CONSTRAINT IF EXISTS "captacao_convocacao_auto_config_ddd_check";
ALTER TABLE "captacao_convocacao_auto_config" ADD CONSTRAINT "captacao_convocacao_auto_config_ddd_check"
    CHECK ("ddd_prioritario" = '' OR "ddd_prioritario" ~ '^[1-9][1-9]$');

INSERT INTO "captacao_audit_actions" ("code") VALUES
    ('UPDATE_CONVOCACAO_AUTOMATICA')
ON CONFLICT ("code") DO NOTHING;

COMMIT;
