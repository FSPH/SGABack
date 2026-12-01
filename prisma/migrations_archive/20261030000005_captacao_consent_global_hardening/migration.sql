-- Captação: endurecimento do consentimento global (revisão de segurança/LGPD). ADITIVA e idempotente
-- (CREATE OR REPLACE FUNCTION / DROP TRIGGER IF EXISTS + CREATE / DROP CONSTRAINT IF EXISTS + ADD). Não edita
-- as migrations 20261030000001..4 (podem já estar aplicadas) e não apaga nem altera dado nenhum.
-- Não depende da 20261030000004 (pode ser aplicada antes ou depois). Ordem completa em docs/captacao.md.
--
-- Garante no BANCO o que o código assume (a prova de consentimento é só-acréscimo e a versão é monotônica):
--   (a) TRUNCATE de captacao_global_consent_versions é barrado (o trigger por linha não pega TRUNCATE);
--   (b) INSERT em versions só aceita a próxima versão G-(n+1) do ponteiro (n = versão vigente; G-1 se vazio):
--       não reabre versão já publicada (nem outro tipo sob a mesma versão), não pula nem recua número;
--   (c) o ponteiro só avança: versão nova existente em versions e estritamente maior (numérica) que a atual
--       (a partir de NULL, qualquer existente); DELETE e TRUNCATE do ponteiro são barrados;
--   (d) CHECK de origem do consentimento no agendamento: AGENDA => sem versão global; GLOBAL => com versão
--       global e com sha256 do aviso.
--
-- ORDEM DO PUT (services/captacaoConsentGlobal.ts): head FOR UPDATE -> INSERT das linhas da versão G-(n+1)
-- (head ainda em G-n, por isso a regra do INSERT compara com o ponteiro atual) -> UPDATE do ponteiro para G-(n+1).

-- ─── (a) versions: TRUNCATE barrado ──────────────────────────────────────────
CREATE OR REPLACE FUNCTION "captacao_global_consent_versions_no_truncate"() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'captacao_global_consent_versions é imutável (TRUNCATE bloqueado)';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "captacao_global_consent_versions_no_truncate" ON "captacao_global_consent_versions";
CREATE TRIGGER "captacao_global_consent_versions_no_truncate"
    BEFORE TRUNCATE ON "captacao_global_consent_versions"
    FOR EACH STATEMENT EXECUTE FUNCTION "captacao_global_consent_versions_no_truncate"();

-- ─── (b) versions: INSERT só da próxima versão ───────────────────────────────
CREATE OR REPLACE FUNCTION "captacao_global_consent_versions_check_insert"() RETURNS trigger AS $$
DECLARE
    head_version TEXT;
    head_n NUMERIC := 0;
BEGIN
    IF NEW."version" !~ '^G-[1-9][0-9]*$' THEN
        RAISE EXCEPTION 'versão global inválida (esperado G-<n> canônico)';
    END IF;

    IF EXISTS (SELECT 1 FROM "captacao_global_consent_versions" v
               WHERE v."kind" = NEW."kind" AND v."version" = NEW."version") THEN
        RAISE EXCEPTION 'a versão % do tipo % já existe (imutável)', NEW."version", NEW."kind";
    END IF;

    SELECT h."current_version" INTO head_version FROM "captacao_global_consent_head" h WHERE h."id" = 1;
    IF head_version IS NOT NULL THEN
        IF head_version !~ '^G-[1-9][0-9]*$' THEN
            RAISE EXCEPTION 'ponteiro do consentimento global com versão inválida';
        END IF;
        head_n := substring(head_version FROM 3)::NUMERIC;
    END IF;

    IF substring(NEW."version" FROM 3)::NUMERIC <> head_n + 1 THEN
        RAISE EXCEPTION 'só é permitido inserir a versão G-% (vigente: %)', head_n + 1, coalesce(head_version, 'vazio');
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "captacao_global_consent_versions_check_insert" ON "captacao_global_consent_versions";
CREATE TRIGGER "captacao_global_consent_versions_check_insert"
    BEFORE INSERT ON "captacao_global_consent_versions"
    FOR EACH ROW EXECUTE FUNCTION "captacao_global_consent_versions_check_insert"();

-- ─── (c) head: só avança; sem DELETE/TRUNCATE ────────────────────────────────
CREATE OR REPLACE FUNCTION "captacao_global_consent_head_check_update"() RETURNS trigger AS $$
BEGIN
    IF NEW."current_version" IS NULL OR NEW."current_version" !~ '^G-[1-9][0-9]*$' THEN
        RAISE EXCEPTION 'o ponteiro do consentimento global não pode voltar a vazio nem receber versão inválida';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM "captacao_global_consent_versions" v WHERE v."version" = NEW."current_version") THEN
        RAISE EXCEPTION 'a versão % não existe em captacao_global_consent_versions', NEW."current_version";
    END IF;
    IF OLD."current_version" IS NOT NULL
       AND substring(NEW."current_version" FROM 3)::NUMERIC <= substring(OLD."current_version" FROM 3)::NUMERIC THEN
        RAISE EXCEPTION 'o ponteiro só avança (% -> % recusado)', OLD."current_version", NEW."current_version";
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "captacao_global_consent_head_check_update" ON "captacao_global_consent_head";
CREATE TRIGGER "captacao_global_consent_head_check_update"
    BEFORE UPDATE ON "captacao_global_consent_head"
    FOR EACH ROW EXECUTE FUNCTION "captacao_global_consent_head_check_update"();

CREATE OR REPLACE FUNCTION "captacao_global_consent_head_no_delete"() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'captacao_global_consent_head não aceita % (ponteiro permanente)', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "captacao_global_consent_head_no_delete" ON "captacao_global_consent_head";
CREATE TRIGGER "captacao_global_consent_head_no_delete"
    BEFORE DELETE ON "captacao_global_consent_head"
    FOR EACH ROW EXECUTE FUNCTION "captacao_global_consent_head_no_delete"();

DROP TRIGGER IF EXISTS "captacao_global_consent_head_no_truncate" ON "captacao_global_consent_head";
CREATE TRIGGER "captacao_global_consent_head_no_truncate"
    BEFORE TRUNCATE ON "captacao_global_consent_head"
    FOR EACH STATEMENT EXECUTE FUNCTION "captacao_global_consent_head_no_delete"();

-- ─── (d) agendamento: origem do consentimento coerente com a prova ───────────
-- NOT VALID: vale para INSERT/UPDATE novos; as linhas antigas (AGENDA, sem versão global) já cumprem a regra,
-- mas não se faz varredura de tabela com lock aqui. Para validar depois:
--   ALTER TABLE "captacao_agendamentos" VALIDATE CONSTRAINT "captacao_agendamentos_consent_source_check";
ALTER TABLE "captacao_agendamentos" DROP CONSTRAINT IF EXISTS "captacao_agendamentos_consent_source_check";
ALTER TABLE "captacao_agendamentos" ADD CONSTRAINT "captacao_agendamentos_consent_source_check"
    CHECK (("consent_source" = 'AGENDA' AND "consent_global_version_id" IS NULL)
        OR ("consent_source" = 'GLOBAL' AND "consent_global_version_id" IS NOT NULL AND "consent_notice_sha256" IS NOT NULL))
    NOT VALID;

-- Reversão (NÃO apagar versões nem agendamentos; só afrouxa as regras):
--   DROP TRIGGER IF EXISTS "captacao_global_consent_versions_no_truncate" ON "captacao_global_consent_versions";
--   DROP TRIGGER IF EXISTS "captacao_global_consent_versions_check_insert" ON "captacao_global_consent_versions";
--   DROP TRIGGER IF EXISTS "captacao_global_consent_head_check_update" ON "captacao_global_consent_head";
--   DROP TRIGGER IF EXISTS "captacao_global_consent_head_no_delete" ON "captacao_global_consent_head";
--   DROP TRIGGER IF EXISTS "captacao_global_consent_head_no_truncate" ON "captacao_global_consent_head";
--   ALTER TABLE "captacao_agendamentos" DROP CONSTRAINT IF EXISTS "captacao_agendamentos_consent_source_check";
--   ALTER TABLE "captacao_agendamentos" ADD CONSTRAINT "captacao_agendamentos_consent_source_check"
--       CHECK ("consent_source" IN ('AGENDA', 'GLOBAL')
--          AND ("consent_source" = 'AGENDA' OR "consent_global_version_id" IS NOT NULL));
