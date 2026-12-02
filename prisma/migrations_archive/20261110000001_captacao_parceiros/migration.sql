-- Captação: parceiros (cadastro reutilizável) e vínculo da campanha por partner_id.
-- Idempotente (CREATE ... IF NOT EXISTS, ADD/DROP COLUMN IF [NOT] EXISTS; CHECKs recriadas com DROP ... IF EXISTS; FK em bloco DO).
-- DESTRUTIVA de propósito (decisão do produto, SEM backfill): as colunas coordinator_name/email/phone, partner_name e
-- partner_logo_url de captacao_campanhas são DROPADAS e o parceiro começa zerado. O coordenador passa a ser dado do PARCEIRO.
-- APLICAR JUNTO com o código novo (deploy único): o código antigo seleciona as colunas dropadas e quebraria, e o código novo
-- grava as novas ações de auditoria (CHECK recriada abaixo) e lê captacao_campanhas.partner_id.
--   captacao_parceiros: INTERNA (nunca na rota pública). name_key UNIQUE = nome normalizado em TS (normalizePartnerName:
--     sem acento, minúsculas, espaços colapsados). cnpj só dígitos, UNIQUE quando informado (NULLs não colidem).
--   captacao_campanhas.partner_id: FK ON DELETE RESTRICT (parceiro com campanha só é inativado). SEM CHECK de obrigatoriedade
--     (campanhas legadas ficam sem parceiro); a regra (local PARCEIRO / público FECHADO_PARCEIRO exigem parceiro) é do Zod/service.
-- Reversão (manual, se preciso; os dados dropados NÃO voltam), NESTA ordem:
--   1) DELETE FROM captacao_audit_log WHERE action IN ('CREATE_PARTNER','UPDATE_PARTNER','SET_PARTNER_ACTIVE','DELETE_PARTNER');
--   2) recolocar a CHECK de ações da auditoria anterior (migration 20261109000001);
--   3) ALTER TABLE captacao_campanhas DROP CONSTRAINT captacao_campanhas_partner_id_fkey, DROP COLUMN partner_id;
--   4) ADD COLUMN coordinator_name TEXT NOT NULL DEFAULT '' (e depois sem default), coordinator_email, coordinator_phone,
--      partner_name, partner_logo_url TEXT; recriar a len_check da migration 20261109000001;
--   5) DROP TABLE captacao_parceiros;

CREATE TABLE IF NOT EXISTS "captacao_parceiros" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "name_key" TEXT NOT NULL,
    "logo_url" TEXT,
    "cnpj" TEXT,
    "coordinator_name" TEXT,
    "coordinator_email" TEXT,
    "coordinator_phone" TEXT,
    "address_line" TEXT,
    "address_number" TEXT,
    "address_complement" TEXT,
    "district" TEXT,
    "city" TEXT,
    "state" TEXT,
    "zip" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "captacao_parceiros_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "captacao_parceiros_name_key_key" ON "captacao_parceiros"("name_key");
CREATE UNIQUE INDEX IF NOT EXISTS "captacao_parceiros_cnpj_key" ON "captacao_parceiros"("cnpj");
CREATE INDEX IF NOT EXISTS "captacao_parceiros_active_idx" ON "captacao_parceiros"("active");

-- Tamanhos e formatos (espelham LIMITS.partner em shared/captacao.ts; endereço == o da campanha).
ALTER TABLE "captacao_parceiros" DROP CONSTRAINT IF EXISTS "captacao_parceiros_len_check";
ALTER TABLE "captacao_parceiros" ADD CONSTRAINT "captacao_parceiros_len_check"
    CHECK (char_length("name") BETWEEN 2 AND 120
       AND char_length("name_key") BETWEEN 1 AND 120
       AND ("cnpj" IS NULL OR "cnpj" ~ '^[0-9]{14}$')
       AND ("logo_url" IS NULL OR (char_length("logo_url") <= 500 AND "logo_url" LIKE 'https://%'))
       AND ("coordinator_name" IS NULL OR char_length("coordinator_name") BETWEEN 2 AND 120)
       AND ("coordinator_email" IS NULL OR char_length("coordinator_email") <= 254)
       AND ("coordinator_phone" IS NULL OR char_length("coordinator_phone") <= 30)
       AND ("address_line" IS NULL OR char_length("address_line") <= 200)
       AND ("address_number" IS NULL OR char_length("address_number") <= 20)
       AND ("address_complement" IS NULL OR char_length("address_complement") <= 100)
       AND ("district" IS NULL OR char_length("district") <= 100)
       AND ("city" IS NULL OR char_length("city") <= 100)
       AND ("state" IS NULL OR char_length("state") = 2)
       AND ("zip" IS NULL OR char_length("zip") = 8));

-- Campanha: o vínculo (nullable; FK RESTRICT) e a saída do coordenador/parceiro em texto livre.
ALTER TABLE "captacao_campanhas" ADD COLUMN IF NOT EXISTS "partner_id" INTEGER;
CREATE INDEX IF NOT EXISTS "captacao_campanhas_partner_id_idx" ON "captacao_campanhas"("partner_id");

DO $$ BEGIN
    ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_partner_id_fkey"
        FOREIGN KEY ("partner_id") REFERENCES "captacao_parceiros"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- A len_check antiga cita as colunas dropadas: sai ANTES, volta DEPOIS sem elas (espelha LIMITS.campaign).
ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_len_check";
ALTER TABLE "captacao_campanhas" DROP COLUMN IF EXISTS "coordinator_name";
ALTER TABLE "captacao_campanhas" DROP COLUMN IF EXISTS "coordinator_email";
ALTER TABLE "captacao_campanhas" DROP COLUMN IF EXISTS "coordinator_phone";
ALTER TABLE "captacao_campanhas" DROP COLUMN IF EXISTS "partner_name";
ALTER TABLE "captacao_campanhas" DROP COLUMN IF EXISTS "partner_logo_url";

ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_len_check"
    CHECK (char_length("name") BETWEEN 2 AND 150
       AND char_length("slug") BETWEEN 2 AND 80
       AND char_length("campaign_code") BETWEEN 3 AND 20
       AND char_length("timezone") <= 64
       AND ("description" IS NULL OR char_length("description") <= 2000)
       AND ("public_text" IS NULL OR char_length("public_text") <= 5000)
       AND ("location_notes" IS NULL OR char_length("location_notes") <= 1000)
       AND ("pre_donation_guidance" IS NULL OR char_length("pre_donation_guidance") <= 3000)
       AND ("internal_notes" IS NULL OR char_length("internal_notes") <= 5000)
       AND ("address_line" IS NULL OR char_length("address_line") <= 200)
       AND ("address_number" IS NULL OR char_length("address_number") <= 20)
       AND ("address_complement" IS NULL OR char_length("address_complement") <= 100)
       AND ("district" IS NULL OR char_length("district") <= 100)
       AND ("city" IS NULL OR char_length("city") <= 100)
       AND ("state" IS NULL OR char_length("state") = 2)
       AND ("zip" IS NULL OR char_length("zip") = 8)
       AND ("utm_source" IS NULL OR char_length("utm_source") <= 100)
       AND ("utm_medium" IS NULL OR char_length("utm_medium") <= 100)
       AND ("utm_campaign" IS NULL OR char_length("utm_campaign") <= 100)
       AND cardinality("material_urls") <= 20);

-- Auditoria: mesmo conjunto de services/captacaoAudit.ts (AUDIT_ACTIONS), mais as ações de parceiro.
ALTER TABLE "captacao_audit_log" DROP CONSTRAINT IF EXISTS "captacao_audit_log_action_check";
ALTER TABLE "captacao_audit_log" ADD CONSTRAINT "captacao_audit_log_action_check"
    CHECK ("action" IN ('LIST_APPOINTMENTS', 'VIEW_APPOINTMENT', 'CANCEL_APPOINTMENT', 'BULK_CANCEL_BY_IP',
                        'SET_ATTENDANCE', 'RESEND_EMAIL', 'ANONYMIZE_APPOINTMENT', 'PERSON_SEARCH', 'SELF_ERASE',
                        'UPDATE_GLOBAL_CONSENT', 'UPDATE_DELIVERY_POLICY',
                        'DONOR_PROFILE_SAVE', 'DONOR_PROFILE_PREFILL', 'DONOR_PROFILE_ERASE',
                        'CREATE_CAMPAIGN', 'UPDATE_CAMPAIGN', 'DELETE_CAMPAIGN', 'SET_CAMPAIGN_STATUS',
                        'GENERATE_CAMPAIGN_AGENDA',
                        'CREATE_PARTNER', 'UPDATE_PARTNER', 'SET_PARTNER_ACTIVE', 'DELETE_PARTNER'));
