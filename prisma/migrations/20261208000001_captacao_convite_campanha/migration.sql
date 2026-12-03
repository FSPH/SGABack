-- Link de convite das campanhas FECHADAS (audience_kind = FECHADO_PARCEIRO), com versão curta (/c/<código>).
--  * captacao_campanhas.invite_token_hash: sha256 (hex) do token do convite. O token NUNCA é persistido (nem em claro, nem cifrado):
--    é derivado por HMAC-SHA256(CAPTACAO_PEPPER, "invite:<campanha>:<rotated_at em ms>") e recomputado no GET do admin; o banco só guarda
--    o hash para comparar. Um dump do banco não permite montar o link;
--  * captacao_campanhas.invite_short_code: código curto (8 chars, alfabeto sem I/O/0/1), UNIQUE (nulos não colidem);
--  * captacao_campanhas.invite_rotated_at: instante da última troca ("Gerar novo link"); null = link original. Entra na derivação do token,
--    então trocar o instante invalida o link anterior;
--  * 2 ações de auditoria novas no lookup captacao_audit_actions (ROTATE_CAMPAIGN_INVITE, SEND_CAMPAIGN_INVITE).
-- Aditiva, idempotente e transacional (nada é dropado, nenhum backfill: o convite nasce no primeiro acesso do gestor).
-- Rollback: ALTER TABLE captacao_campanhas DROP COLUMN invite_token_hash, DROP COLUMN invite_short_code, DROP COLUMN invite_rotated_at;
-- DELETE das 2 ações do log e do lookup (só depois de reverter o código que as grava).

BEGIN;
SET LOCAL lock_timeout = '15s';

ALTER TABLE "captacao_campanhas" ADD COLUMN IF NOT EXISTS "invite_token_hash" TEXT;
ALTER TABLE "captacao_campanhas" ADD COLUMN IF NOT EXISTS "invite_short_code" TEXT;
ALTER TABLE "captacao_campanhas" ADD COLUMN IF NOT EXISTS "invite_rotated_at" TIMESTAMPTZ(3);

CREATE UNIQUE INDEX IF NOT EXISTS "captacao_campanhas_invite_short_code_key" ON "captacao_campanhas"("invite_short_code");

ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_invite_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_invite_check"
    CHECK (("invite_token_hash" IS NULL OR "invite_token_hash" ~ '^[0-9a-f]{64}$')
       AND ("invite_short_code" IS NULL OR "invite_short_code" ~ '^[A-HJ-NP-Z2-9]{8}$'));

-- ─── Ações de auditoria (lookup) ────────────────────────────────────────────
INSERT INTO "captacao_audit_actions" ("code") VALUES
  ('ROTATE_CAMPAIGN_INVITE'),
  ('SEND_CAMPAIGN_INVITE')
ON CONFLICT ("code") DO NOTHING;

COMMIT;
