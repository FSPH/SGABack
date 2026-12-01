-- Captação: o intervalo do bloco passa a viver SÓ na regra de atendimento (captacao_agenda_regras).
-- ADITIVA e idempotente (UPDATE só onde NULL; SET NOT NULL / SET DEFAULT / CREATE OR REPLACE são re-executáveis).
-- Não edita migrations anteriores e NÃO dropa nenhuma coluna.
--
-- Ordem de deploy: aplicar ANTES do código novo (ver docs/captacao.md). Janela com o código antigo: o trigger
-- abaixo preenche, a partir da agenda, um intervalo NULL que o código antigo ainda possa enviar, para o
-- NOT NULL não derrubar o PUT /agendas/:id/regras antigo. É uma ponte transitória (inerte quando o código
-- novo, que sempre envia o intervalo, estiver no ar); pode ser removida numa migration futura.

-- 1) Backfill: regra sem intervalo herda o da agenda (comportamento atual de slots: regra ?? agenda).
UPDATE "captacao_agenda_regras" r
   SET "slot_interval_minutes" = a."slot_interval_minutes"
  FROM "captacao_agendas" a
 WHERE r."agenda_id" = a."id" AND r."slot_interval_minutes" IS NULL;

-- 2) Ponte para o código antigo (antes do NOT NULL, para não haver janela sem cobertura).
CREATE OR REPLACE FUNCTION "captacao_regras_fill_interval"() RETURNS trigger AS $$
BEGIN
    IF NEW."slot_interval_minutes" IS NULL THEN
        SELECT "slot_interval_minutes" INTO NEW."slot_interval_minutes"
          FROM "captacao_agendas" WHERE "id" = NEW."agenda_id";
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "captacao_regras_fill_interval" ON "captacao_agenda_regras";
CREATE TRIGGER "captacao_regras_fill_interval"
    BEFORE INSERT OR UPDATE ON "captacao_agenda_regras"
    FOR EACH ROW EXECUTE FUNCTION "captacao_regras_fill_interval"();

-- 3) Regra com intervalo obrigatório. O CHECK captacao_agenda_regras_override_check (5..720) é mantido.
ALTER TABLE "captacao_agenda_regras" ALTER COLUMN "slot_interval_minutes" SET NOT NULL;

-- 4) Coluna LEGADA da agenda: não é mais lida nem escrita pelo código novo. Fica NOT NULL (e com o CHECK
--    captacao_agendas_capacity_check 5..720) mas ganha DEFAULT 15, para que o INSERT do código novo, que a
--    omite, continue válido. Escolha mais segura: não relaxa a coluna para o código antigo e não a dropa.
ALTER TABLE "captacao_agendas" ALTER COLUMN "slot_interval_minutes" SET DEFAULT 15;

-- Reversão manual (se precisar voltar ao código antigo):
--   DROP TRIGGER IF EXISTS "captacao_regras_fill_interval" ON "captacao_agenda_regras";
--   ALTER TABLE "captacao_agenda_regras" ALTER COLUMN "slot_interval_minutes" DROP NOT NULL;
--   ALTER TABLE "captacao_agendas" ALTER COLUMN "slot_interval_minutes" DROP DEFAULT;
