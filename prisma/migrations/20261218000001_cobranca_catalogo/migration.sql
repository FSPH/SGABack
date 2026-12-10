-- Cobrança (fatia 1/3): catálogo de módulos cobráveis e preços versionados. ADITIVA: só tabelas novas; nada existente é alterado.
--  * billing_modules: módulo comercial editável pelo super-admin. `permission_modules` = CHAVES do catálogo de permissões (permissionRegistry)
--    que o módulo libera. O "Núcleo" (identidade, cobranca) NUNCA entra aqui: é sempre livre. A semente abaixo reflete o registro real
--    (src/modules/{chamada,captacao}/domain/permissions.ts); um teste estático (migrations.cobranca.test.ts) acusa divergência.
--  * billing_module_prices: preço VERSIONADO e IMUTÁVEL (mudou o preço = linha nova; só `is_current` muda na antiga). Exatamente UMA
--    linha is_current por módulo (índice parcial único). Centavos inteiros, > 0, BRL, mensal. Sem preço atual o módulo não é contratável.
-- Sem semente de preço (o preço é decisão comercial do super-admin). Sem FK para users (autor = id, como auth_audit_log).
-- Idempotente (CREATE ... IF NOT EXISTS; semente com ON CONFLICT DO NOTHING; 2ª execução = no-op), transacional, com lock_timeout.
-- Rollback (manual, só antes de existir assinatura/item): DROP TABLE IF EXISTS billing_module_prices; DROP TABLE IF EXISTS billing_modules;

BEGIN;
SET LOCAL lock_timeout = '15s';

CREATE TABLE IF NOT EXISTS "billing_modules" (
    "id" SERIAL NOT NULL,
    "code" TEXT NOT NULL,
    "nome" TEXT NOT NULL,
    "descricao" TEXT,
    "permission_modules" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "ativo" BOOLEAN NOT NULL DEFAULT true,
    "ordem" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "billing_modules_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "billing_modules_code_check" CHECK ("code" ~ '^[a-z][a-z0-9_]{1,39}$' AND "code" NOT IN ('identidade', 'cobranca', 'nucleo'))
);

CREATE TABLE IF NOT EXISTS "billing_module_prices" (
    "id" SERIAL NOT NULL,
    "module_id" INTEGER NOT NULL,
    "amount_cents" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'brl',
    "interval" TEXT NOT NULL DEFAULT 'month',
    "is_current" BOOLEAN NOT NULL DEFAULT true,
    "motivo" TEXT,
    "created_by" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "billing_module_prices_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "billing_module_prices_amount_check" CHECK ("amount_cents" > 0),
    CONSTRAINT "billing_module_prices_currency_check" CHECK ("currency" = 'brl'),
    CONSTRAINT "billing_module_prices_interval_check" CHECK ("interval" = 'month'),
    CONSTRAINT "billing_module_prices_module_id_fkey" FOREIGN KEY ("module_id") REFERENCES "billing_modules"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "billing_modules_code_key" ON "billing_modules"("code");
CREATE INDEX IF NOT EXISTS "billing_module_prices_module_id_created_at_idx" ON "billing_module_prices"("module_id", "created_at");
-- Uma única versão corrente por módulo (uma nova versão aposenta a anterior na mesma transação).
CREATE UNIQUE INDEX IF NOT EXISTS "billing_module_prices_current_key" ON "billing_module_prices"("module_id") WHERE "is_current";

-- Semente do catálogo (permission_modules = chaves reais do registro; analytics.* saiu do módulo "chamada").
INSERT INTO "billing_modules" ("code", "nome", "descricao", "permission_modules", "ordem") VALUES
  ('chamada', 'Chamada de senhas', 'Totem, recepção, operação de salas, painéis, fluxos e cadastros do atendimento.',
   ARRAY['app.acessar','chamada.operar','chamada.recepcao','chamada.fila.ler','admin.referencias.ler','acompanhamento.fluxo.ler','acompanhamento.fluxo.mover','acompanhamento.historico.ler','cadastros.unidades.ler','cadastros.unidades.escrever','cadastros.servicos.ler','cadastros.servicos.escrever','cadastros.salas.ler','cadastros.salas.escrever','cadastros.salas.liberar','cadastros.fluxos.ler','cadastros.fluxos.escrever','cadastros.prioridades.ler','cadastros.prioridades.escrever','dispositivos.totens.ler','dispositivos.totens.escrever','dispositivos.paineis.ler','dispositivos.paineis.escrever','sistema.configuracoes.ler','sistema.configuracoes.escrever']::TEXT[], 10),
  ('captacao', 'Captação de doadores', 'Agendas, agendamentos, doadores, campanhas, parceiros, página pública e consentimento (LGPD).',
   ARRAY['captacao.atendimento','captacao.agendas.gerir','captacao.agendamentos.gerir','captacao.agendamentos.ler','captacao.doadores.gerir','captacao.campanhas.gerir','captacao.parceiros.gerir','captacao.tiposacao.gerir','captacao.pagina.gerir','sistema.consentimento.gerir']::TEXT[], 20),
  ('analytics', 'Analytics', 'Indicadores, painéis analíticos, exportação e metas.',
   ARRAY['analytics.ler','analytics.exportar','analytics.metas.gerir']::TEXT[], 30)
ON CONFLICT ("code") DO NOTHING;

COMMIT;
