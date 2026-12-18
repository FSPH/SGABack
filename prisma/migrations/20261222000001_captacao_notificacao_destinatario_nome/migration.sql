-- Nome opcional do destinatário interno: o aviso por e-mail abre com "Olá, <nome>!". Aditiva e idempotente (coluna NULL, sem default).
ALTER TABLE "captacao_notificacao_destinatarios" ADD COLUMN IF NOT EXISTS "nome" TEXT;
