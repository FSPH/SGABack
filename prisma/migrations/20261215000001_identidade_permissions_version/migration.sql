-- Fatia 3 (identidade): versão das permissões do usuário. O access token carrega `ver`; qualquer mudança que afete o acesso
-- (papéis, overrides, teto da empresa, desativação, troca de senha) incrementa a coluna e o token antigo deixa de valer
-- (o cliente renova pelo refresh). Idempotente (IF NOT EXISTS); não reescreve migrations já aplicadas.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "permissions_version" INTEGER NOT NULL DEFAULT 0;
