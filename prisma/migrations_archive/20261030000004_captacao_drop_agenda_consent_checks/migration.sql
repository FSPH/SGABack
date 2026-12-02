-- Captação (migration B do consentimento global): remove os 3 CHECKs que exigiam os textos de consentimento
-- POR AGENDA em agenda ACTIVE. Com o consentimento global esses textos deixam de existir na agenda.
--
-- APLICAR SOMENTE DEPOIS de o código novo estar no ar (o código antigo ainda depende destes CHECKs como
-- rede de segurança). Com o código novo no ar e esta migration pendente, ativar uma agenda NOVA falha no
-- banco (privacy_notice vazio) até aplicá-la. Ordem completa em docs/captacao.md.
-- Idempotente (DROP CONSTRAINT IF EXISTS). Não dropa colunas.

ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_active_privacy_notice_check";
ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_active_health_consent_check";
ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_active_guardian_consent_check";

-- Reversão (voltar ao código antigo; NOT VALID = só vale para escritas novas, como nas migrations originais):
--   ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_active_privacy_notice_check"
--       CHECK ("status" <> 'ACTIVE' OR length(trim(coalesce("privacy_notice", ''))) > 0) NOT VALID;
--   ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_active_health_consent_check"
--       CHECK ("status" <> 'ACTIVE' OR "published_questionnaire_id" IS NULL
--              OR length(trim(coalesce("health_consent_text", ''))) > 0) NOT VALID;
--   ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_active_guardian_consent_check"
--       CHECK ("status" <> 'ACTIVE'
--              OR NOT ("accepts_minors" OR coalesce("min_age", 18) < 18)
--              OR length(trim(coalesce("guardian_consent_text", ''))) > 0) NOT VALID;
