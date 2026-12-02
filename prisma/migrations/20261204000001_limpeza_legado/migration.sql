-- Fase 4 da refatoração do banco: remove colunas legadas (o código já não as lê nem grava) e congela a prova legada.
--  1. copia para captacao_consent_versions (prova imutável) os textos de consentimento que ainda vivem em colunas da
--     agenda (privacy_notice / health_consent_text / guardian_consent_text, na consent_version da agenda) — ANTES do drop;
--  2. congela captacao_consent_versions: DELETE e TRUNCATE bloqueados (UPDATE já era) e FK da agenda CASCADE -> RESTRICT;
--  3. remove o trigger-ponte captacao_regras_fill_interval (lia captacao_agendas.slot_interval_minutes) e recria
--     captacao_agendas_capacity_check SEM a coluna (DROP COLUMN apagaria a CHECK inteira em silêncio);
--  4. DROP das colunas: captacao_agendas (privacy_notice, consent_version, health_consent_text, guardian_consent_text,
--     slot_interval_minutes), display_settings (priority_text_1..4, priority_emoji_1..4), tickets (rating, called_rooms —
--     substituída pela linha do tempo ticket_events).
-- Idempotente e transacional. Rollback de aplicação = restaurar o dump (a imagem antiga lê essas colunas).

BEGIN;
SET LOCAL lock_timeout = '15s';

-- ─── 1. Prova legada: copia os textos das colunas da agenda ─────────────────
-- Versão já gravada com o MESMO texto: nada muda. Versão já gravada com texto DIFERENTE do atual (texto alterado fora
-- do fluxo): a prova gravada é preservada e o texto atual NÃO se perde: entra como "<versão>-pre-drop" + WARNING com a
-- contagem (conciliação com o jurídico; ver docs/banco-refatoracao.md).
DO $$
DECLARE divergentes int;
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'captacao_agendas' AND column_name = 'privacy_notice') THEN
    CREATE TEMP TABLE legado_textos ON COMMIT DROP AS
    SELECT a."id" AS agenda_id, t.kind, a."consent_version" AS version, t.txt,
           encode(sha256(convert_to(t.txt, 'UTF8')), 'hex') AS sha
      FROM "captacao_agendas" a
     CROSS JOIN LATERAL (VALUES ('PRIVACY', a."privacy_notice"), ('HEALTH', a."health_consent_text"),
                                ('GUARDIAN', a."guardian_consent_text")) AS t(kind, txt)
     WHERE length(trim(coalesce(t.txt, ''))) > 0;

    SELECT count(*) INTO divergentes FROM legado_textos l
      JOIN "captacao_consent_versions" v ON v."agenda_id" = l.agenda_id AND v."kind" = l.kind AND v."version" = l.version
     WHERE v."notice_sha256" <> l.sha;
    IF divergentes > 0 THEN
      RAISE WARNING 'prova legada: % texto(s) atual(is) de agenda divergem da versão já gravada; guardados como <versão>-pre-drop', divergentes;
    END IF;

    INSERT INTO "captacao_consent_versions" ("agenda_id", "kind", "version", "notice_text", "notice_sha256")
    SELECT l.agenda_id, l.kind,
           CASE WHEN v."id" IS NULL THEN l.version ELSE l.version || '-pre-drop' END,
           l.txt, l.sha
      FROM legado_textos l
      LEFT JOIN "captacao_consent_versions" v
        ON v."agenda_id" = l.agenda_id AND v."kind" = l.kind AND v."version" = l.version
     WHERE v."id" IS NULL OR v."notice_sha256" <> l.sha
    ON CONFLICT ("agenda_id", "kind", "version") DO NOTHING;
  END IF;
END $$;

-- ─── 2. Congela a prova legada ──────────────────────────────────────────────
DROP TRIGGER IF EXISTS captacao_consent_versions_no_delete ON public.captacao_consent_versions;
CREATE TRIGGER captacao_consent_versions_no_delete BEFORE DELETE ON public.captacao_consent_versions FOR EACH ROW EXECUTE FUNCTION captacao_consent_versions_immutable();
DROP TRIGGER IF EXISTS captacao_consent_versions_no_truncate ON public.captacao_consent_versions;
CREATE TRIGGER captacao_consent_versions_no_truncate BEFORE TRUNCATE ON public.captacao_consent_versions FOR EACH STATEMENT EXECUTE FUNCTION captacao_consent_versions_immutable();

ALTER TABLE "captacao_consent_versions" DROP CONSTRAINT IF EXISTS "captacao_consent_versions_agenda_id_fkey";
ALTER TABLE "captacao_consent_versions" ADD CONSTRAINT "captacao_consent_versions_agenda_id_fkey"
  FOREIGN KEY ("agenda_id") REFERENCES "captacao_agendas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ─── 3. Intervalo só na regra: sem ponte para a coluna da agenda ────────────
DROP TRIGGER IF EXISTS captacao_regras_fill_interval ON public.captacao_agenda_regras;
DROP FUNCTION IF EXISTS public.captacao_regras_fill_interval();

ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_capacity_check";
ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_capacity_check" CHECK (
  (slot_capacity >= 1) AND ((daily_capacity IS NULL) OR (daily_capacity >= 1)) AND (min_advance_minutes >= 0)
  AND ((max_advance_days >= 1) AND (max_advance_days <= 365))
) NOT VALID;
DO $$ BEGIN
  ALTER TABLE "captacao_agendas" VALIDATE CONSTRAINT "captacao_agendas_capacity_check";
EXCEPTION WHEN check_violation THEN
  RAISE WARNING 'CHECK captacao_agendas_capacity_check ficou NOT VALID: há linhas antigas que a violam';
END $$;

-- ─── 4. Colunas legadas ─────────────────────────────────────────────────────
ALTER TABLE "captacao_agendas"
  DROP COLUMN IF EXISTS "privacy_notice",
  DROP COLUMN IF EXISTS "consent_version",
  DROP COLUMN IF EXISTS "health_consent_text",
  DROP COLUMN IF EXISTS "guardian_consent_text",
  DROP COLUMN IF EXISTS "slot_interval_minutes";

ALTER TABLE "display_settings"
  DROP COLUMN IF EXISTS "priority_text_1",
  DROP COLUMN IF EXISTS "priority_text_2",
  DROP COLUMN IF EXISTS "priority_text_3",
  DROP COLUMN IF EXISTS "priority_text_4",
  DROP COLUMN IF EXISTS "priority_emoji_1",
  DROP COLUMN IF EXISTS "priority_emoji_2",
  DROP COLUMN IF EXISTS "priority_emoji_3",
  DROP COLUMN IF EXISTS "priority_emoji_4";

ALTER TABLE "tickets"
  DROP COLUMN IF EXISTS "rating",
  DROP COLUMN IF EXISTS "called_rooms";

COMMIT;
