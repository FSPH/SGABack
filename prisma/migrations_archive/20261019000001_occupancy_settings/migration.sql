-- Ocupação de sala: parâmetros configuráveis (global + override por sala) e flag de ociosidade.
-- Idempotente.

-- rooms.max_operators passa a ser override opcional (NULL = padrão global)
ALTER TABLE "rooms" ALTER COLUMN "max_operators" DROP NOT NULL;
ALTER TABLE "rooms" ALTER COLUMN "max_operators" DROP DEFAULT;

-- Comportamento preservado: o padrão global é 1, então salas com 1 voltam a "usar o padrão".
-- NOTA: em produção o deploy usa `prisma db push` (ver Dockerfile), que NÃO executa este UPDATE.
-- Lá, salas com max_operators=1 continuam com override explícito 1 (efeito idêntico enquanto o padrão for 1).
UPDATE "rooms" SET "max_operators" = NULL WHERE "max_operators" = 1;

-- room_occupancies.idle
ALTER TABLE "room_occupancies" ADD COLUMN IF NOT EXISTS "idle" BOOLEAN NOT NULL DEFAULT false;

-- system_settings
CREATE TABLE IF NOT EXISTS "system_settings" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_by" INTEGER,

    CONSTRAINT "system_settings_pkey" PRIMARY KEY ("key")
);
