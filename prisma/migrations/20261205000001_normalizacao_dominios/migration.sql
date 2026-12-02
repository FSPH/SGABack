-- Fase 5 da refatoração do banco: domínios fechados e lookup de auditoria.
--  * tickets.status / rooms.room_type / display_settings.media_type ganham CHECK (valores em src/modules/chamada/domain/domains.ts);
--    dados legados são normalizados antes: status 'perdido' -> 'perdida'; room_type desk/office/med -> guiche/sala/consultorio;
--    room_type/media_type fora do domínio -> 'sala'/'youtube' (WARNING com a contagem; uma CHECK NOT VALID ainda bloquearia
--    qualquer UPDATE da linha). tickets.status fora do domínio NÃO é inventado: a CHECK fica NOT VALID (WARNING);
--  * tickets.priority_type passa a ter FK para priority_types.code (UPDATE CASCADE, DELETE RESTRICT; NOT VALID + VALIDATE
--    tolerante: histórico com código órfão só gera WARNING);
--  * captacao_audit_log.action: a CHECK recriada a cada feature vira a tabela captacao_audit_actions + FK (ação nova =
--    INSERT na tabela, sem varrer o log). A CHECK antiga é removida.
-- Idempotente e transacional. Rollback de aplicação = restaurar o dump.

BEGIN;
SET LOCAL lock_timeout = '15s';

-- ─── Normaliza dados legados ────────────────────────────────────────────────
UPDATE "tickets" SET "status" = 'perdida' WHERE "status" = 'perdido';
UPDATE "rooms" SET "room_type" = CASE "room_type" WHEN 'desk' THEN 'guiche' WHEN 'office' THEN 'sala' WHEN 'med' THEN 'consultorio' END
 WHERE "room_type" IN ('desk', 'office', 'med');

DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM "rooms" WHERE "room_type" NOT IN ('guiche', 'sala', 'consultorio');
  IF n > 0 THEN
    RAISE WARNING '% sala(s) com room_type fora do domínio passaram a "sala"', n;
    UPDATE "rooms" SET "room_type" = 'sala' WHERE "room_type" NOT IN ('guiche', 'sala', 'consultorio');
  END IF;
  SELECT count(*) INTO n FROM "display_settings" WHERE "media_type" NOT IN ('youtube', 'video', 'mixed');
  IF n > 0 THEN
    RAISE WARNING '% painel(is) com media_type fora do domínio passaram a "youtube"', n;
    UPDATE "display_settings" SET "media_type" = 'youtube' WHERE "media_type" NOT IN ('youtube', 'video', 'mixed');
  END IF;
END $$;

-- ─── CHECKs de domínio (NOT VALID + VALIDATE tolerante) ─────────────────────
ALTER TABLE "tickets" DROP CONSTRAINT IF EXISTS "tickets_status_check";
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_status_check" CHECK (status = ANY (ARRAY['waiting'::text, 'called'::text, 'in_service'::text, 'paused'::text, 'finished'::text, 'cancelled'::text, 'absent'::text, 'perdida'::text, 'unfit'::text])) NOT VALID;
ALTER TABLE "rooms" DROP CONSTRAINT IF EXISTS "rooms_room_type_check";
ALTER TABLE "rooms" ADD CONSTRAINT "rooms_room_type_check" CHECK (room_type = ANY (ARRAY['guiche'::text, 'sala'::text, 'consultorio'::text])) NOT VALID;
ALTER TABLE "display_settings" DROP CONSTRAINT IF EXISTS "display_settings_media_type_check";
ALTER TABLE "display_settings" ADD CONSTRAINT "display_settings_media_type_check" CHECK (media_type = ANY (ARRAY['youtube'::text, 'video'::text, 'mixed'::text])) NOT VALID;

-- ─── FK tickets.priority_type -> priority_types.code ────────────────────────
ALTER TABLE "tickets" DROP CONSTRAINT IF EXISTS "tickets_priority_type_fkey";
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_priority_type_fkey" FOREIGN KEY ("priority_type") REFERENCES "priority_types"("code") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- ─── Lookup de ações de auditoria ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "captacao_audit_actions" ("code" TEXT NOT NULL, CONSTRAINT "captacao_audit_actions_pkey" PRIMARY KEY ("code"));
INSERT INTO "captacao_audit_actions" ("code") VALUES
  ('LIST_APPOINTMENTS'),
  ('VIEW_APPOINTMENT'),
  ('CANCEL_APPOINTMENT'),
  ('BULK_CANCEL_BY_IP'),
  ('SET_ATTENDANCE'),
  ('RESEND_EMAIL'),
  ('ANONYMIZE_APPOINTMENT'),
  ('PERSON_SEARCH'),
  ('SELF_ERASE'),
  ('UPDATE_GLOBAL_CONSENT'),
  ('UPDATE_DELIVERY_POLICY'),
  ('DONOR_PROFILE_SAVE'),
  ('DONOR_PROFILE_PREFILL'),
  ('DONOR_PROFILE_ERASE'),
  ('CREATE_CAMPAIGN'),
  ('UPDATE_CAMPAIGN'),
  ('DELETE_CAMPAIGN'),
  ('SET_CAMPAIGN_STATUS'),
  ('GENERATE_CAMPAIGN_AGENDA'),
  ('CREATE_PARTNER'),
  ('UPDATE_PARTNER'),
  ('SET_PARTNER_ACTIVE'),
  ('DELETE_PARTNER'),
  ('LINK_CAMPAIGN_AGENDA'),
  ('UNLINK_CAMPAIGN_AGENDA')
ON CONFLICT ("code") DO NOTHING;
-- ações já gravadas no log (histórico) que não estão na lista entram na tabela, para a FK validar
INSERT INTO "captacao_audit_actions" ("code") SELECT DISTINCT "action" FROM "captacao_audit_log" ON CONFLICT ("code") DO NOTHING;
ALTER TABLE "captacao_audit_log" DROP CONSTRAINT IF EXISTS "captacao_audit_log_action_check";
ALTER TABLE "captacao_audit_log" DROP CONSTRAINT IF EXISTS "captacao_audit_log_action_fkey";
ALTER TABLE "captacao_audit_log" ADD CONSTRAINT "captacao_audit_log_action_fkey" FOREIGN KEY ("action") REFERENCES "captacao_audit_actions"("code") ON DELETE RESTRICT ON UPDATE RESTRICT NOT VALID;

-- ─── VALIDATE tolerante ─────────────────────────────────────────────────────
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT conrelid::regclass::text AS tbl, conname FROM pg_constraint
            WHERE NOT convalidated AND connamespace = 'public'::regnamespace
              AND conname IN ('tickets_status_check', 'rooms_room_type_check', 'display_settings_media_type_check',
                              'tickets_priority_type_fkey', 'captacao_audit_log_action_fkey')
  LOOP
    BEGIN
      EXECUTE format('ALTER TABLE %s VALIDATE CONSTRAINT %I', r.tbl, r.conname);
    EXCEPTION WHEN check_violation OR foreign_key_violation THEN
      RAISE WARNING 'constraint % em % ficou NOT VALID: há linhas antigas que a violam (npm run db:diagnostico)', r.conname, r.tbl;
    END;
  END LOOP;
END $$;

COMMIT;
