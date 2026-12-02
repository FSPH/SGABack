-- Analytics: diretório de nomes de operadores (id -> nome) para o ranking de SLA. Idempotente.
-- Alimentado em best-effort quando o operador ocupa uma sala; sem backfill (nomes vivem no barramento externo).

CREATE TABLE IF NOT EXISTS "operator_directory" (
    "operator_id" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "operator_directory_pkey" PRIMARY KEY ("operator_id")
);
