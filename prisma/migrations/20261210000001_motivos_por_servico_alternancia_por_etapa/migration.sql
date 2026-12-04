-- Dois cadastros que o protótipo move da sala para onde fazem sentido:
--  * Motivos de finalização: passam a ser do SERVIÇO (service_cancel_reasons). Os motivos antigos da sala são copiados para cada
--    serviço que a sala atende (sem repetir texto no mesmo serviço), para ninguém perder o catálogo. A tabela room_cancel_reasons FICA
--    (o operador ainda aceita motivo antigo da sala; nada é apagado).
--  * Alternância de prioridade: passa a ser da ETAPA do fluxo (workflow_steps.priority_alternation_count, 0 = desligada).
--    NULL = etapa antiga: vale o valor gravado na sala. O valor da sala também FICA (compatibilidade).
-- Aditiva, idempotente e transacional. Rollback: DROP TABLE service_cancel_reasons;
-- ALTER TABLE workflow_steps DROP COLUMN priority_alternation_count (só depois de reverter o código).

BEGIN;
SET LOCAL lock_timeout = '15s';

CREATE TABLE IF NOT EXISTS "service_cancel_reasons" (
    "id" SERIAL NOT NULL,
    "service_id" INTEGER NOT NULL,
    "label" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "service_cancel_reasons_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "service_cancel_reasons_service_id_idx" ON "service_cancel_reasons"("service_id");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'service_cancel_reasons_service_id_fkey') THEN
    ALTER TABLE "service_cancel_reasons"
      ADD CONSTRAINT "service_cancel_reasons_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "services"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- Copia os motivos ativos das salas para os serviços delas (só o que ainda não existe no serviço, ignorando caixa).
INSERT INTO "service_cancel_reasons" ("service_id", "label", "sort_order")
SELECT sr."service_id", MIN(r."label"), MIN(r."sort_order")
FROM "room_cancel_reasons" r
JOIN "service_rooms" sr ON sr."room_id" = r."room_id"
WHERE r."is_active" = true
  AND NOT EXISTS (
    SELECT 1 FROM "service_cancel_reasons" x
    WHERE x."service_id" = sr."service_id" AND lower(x."label") = lower(r."label")
  )
GROUP BY sr."service_id", lower(r."label");

ALTER TABLE "workflow_steps" ADD COLUMN IF NOT EXISTS "priority_alternation_count" INTEGER;
ALTER TABLE "workflow_steps" DROP CONSTRAINT IF EXISTS "workflow_steps_alternation_check";
ALTER TABLE "workflow_steps" ADD CONSTRAINT "workflow_steps_alternation_check"
    CHECK ("priority_alternation_count" IS NULL OR "priority_alternation_count" BETWEEN 0 AND 100);

COMMIT;
