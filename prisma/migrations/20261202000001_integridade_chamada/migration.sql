-- Fase 2 da refatoração do banco: integridade da chamada (e FKs de unidade/serviço da captação).
--  * histórico de senhas nunca é apagado em cascata: tickets -> units/services e workflow_steps -> services viram RESTRICT
--    (excluir unidade/serviço com histórico responde 409; o caminho é desativar);
--  * services.unit_id, captacao_agendas.unit_id/service_id e captacao_campanhas.unit_id/service_id ganham FK RESTRICT
--    (NOT VALID + VALIDATE tolerante: órfão antigo só gera WARNING, linhas novas já são verificadas);
--  * junções (service_rooms, workflow_step_rooms, display_panel_services, display_panel_rooms) sem duplicata e com UNIQUE;
--  * workflow_steps (workflow_id, step_order) UNIQUE — tolerante: renumerar etapas mudaria o sentido de current_step das
--    senhas em andamento, então duplicata existente só gera WARNING (npm run db:diagnostico mostra);
--  * captacao_agendamentos.consent_source passa a ter default GLOBAL (todo agendamento novo já é GLOBAL).
-- Idempotente e transacional.

BEGIN;
SET LOCAL lock_timeout = '15s';

-- ─── Junções: remove duplicatas (mantém o menor id) ─────────────────────────
DELETE FROM "service_rooms" a USING "service_rooms" b
 WHERE a."service_id" = b."service_id" AND a."room_id" = b."room_id" AND a."id" > b."id";
DELETE FROM "workflow_step_rooms" a USING "workflow_step_rooms" b
 WHERE a."workflow_step_id" = b."workflow_step_id" AND a."room_id" = b."room_id" AND a."id" > b."id";
DELETE FROM "display_panel_services" a USING "display_panel_services" b
 WHERE a."panel_id" = b."panel_id" AND a."service_id" = b."service_id" AND a."id" > b."id";
DELETE FROM "display_panel_rooms" a USING "display_panel_rooms" b
 WHERE a."panel_id" = b."panel_id" AND a."room_id" = b."room_id" AND a."id" > b."id";

CREATE UNIQUE INDEX IF NOT EXISTS "service_rooms_service_id_room_id_key" ON "service_rooms"("service_id", "room_id");
CREATE UNIQUE INDEX IF NOT EXISTS "workflow_step_rooms_workflow_step_id_room_id_key" ON "workflow_step_rooms"("workflow_step_id", "room_id");
CREATE UNIQUE INDEX IF NOT EXISTS "display_panel_services_panel_id_service_id_key" ON "display_panel_services"("panel_id", "service_id");
CREATE UNIQUE INDEX IF NOT EXISTS "display_panel_rooms_panel_id_room_id_key" ON "display_panel_rooms"("panel_id", "room_id");

-- ─── workflow_steps: ordem única por workflow (substitui o índice não-único) ──
DO $$ BEGIN
  CREATE UNIQUE INDEX IF NOT EXISTS "workflow_steps_workflow_id_step_order_key" ON "workflow_steps"("workflow_id", "step_order");
  DROP INDEX IF EXISTS "workflow_steps_workflow_id_step_order_idx";
EXCEPTION WHEN unique_violation THEN
  RAISE WARNING 'workflow_steps tem etapas com step_order repetido: UNIQUE não criado (rode npm run db:diagnostico)';
END $$;

-- ─── Índices para as FKs novas ──────────────────────────────────────────────
CREATE INDEX IF NOT EXISTS "services_unit_id_idx" ON "services"("unit_id");
CREATE INDEX IF NOT EXISTS "captacao_agendas_service_id_idx" ON "captacao_agendas"("service_id");
CREATE INDEX IF NOT EXISTS "captacao_campanhas_service_id_idx" ON "captacao_campanhas"("service_id");

-- ─── FKs: CASCADE -> RESTRICT e FKs novas ───────────────────────────────────
ALTER TABLE "tickets" DROP CONSTRAINT IF EXISTS "tickets_service_id_fkey";
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "services"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "tickets" DROP CONSTRAINT IF EXISTS "tickets_unit_id_fkey";
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_unit_id_fkey" FOREIGN KEY ("unit_id") REFERENCES "units"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "workflow_steps" DROP CONSTRAINT IF EXISTS "workflow_steps_service_id_fkey";
ALTER TABLE "workflow_steps" ADD CONSTRAINT "workflow_steps_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "services"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "services" DROP CONSTRAINT IF EXISTS "services_unit_id_fkey";
ALTER TABLE "services" ADD CONSTRAINT "services_unit_id_fkey" FOREIGN KEY ("unit_id") REFERENCES "units"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_unit_id_fkey";
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_unit_id_fkey" FOREIGN KEY ("unit_id") REFERENCES "units"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_service_id_fkey";
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "services"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_unit_id_fkey";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_unit_id_fkey" FOREIGN KEY ("unit_id") REFERENCES "units"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_service_id_fkey";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "services"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT conrelid::regclass::text AS tbl, conname FROM pg_constraint
            WHERE contype = 'f' AND NOT convalidated AND connamespace = 'public'::regnamespace
              AND conname IN ('tickets_service_id_fkey', 'tickets_unit_id_fkey', 'workflow_steps_service_id_fkey',
                              'services_unit_id_fkey', 'captacao_agendas_unit_id_fkey', 'captacao_agendas_service_id_fkey',
                              'captacao_campanhas_unit_id_fkey', 'captacao_campanhas_service_id_fkey')
  LOOP
    BEGIN
      EXECUTE format('ALTER TABLE %s VALIDATE CONSTRAINT %I', r.tbl, r.conname);
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE WARNING 'FK % em % ficou NOT VALID: há linhas antigas apontando para registro inexistente', r.conname, r.tbl;
    END;
  END LOOP;
END $$;

-- ─── Captação: todo agendamento novo é GLOBAL ───────────────────────────────
ALTER TABLE "captacao_agendamentos" ALTER COLUMN "consent_source" SET DEFAULT 'GLOBAL';

COMMIT;
