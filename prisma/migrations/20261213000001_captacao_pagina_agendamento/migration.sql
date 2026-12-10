-- Página de agendamento (Captação): configuração única (linha id = 1) do que o público vê e das regras da vitrine pública.
--  * aparência: título, apresentação, nome no cabeçalho e logo (URL http(s) ou imagem PNG/JPEG embutida);
--  * serviços exibidos na primeira tela (todos com agenda aberta, ou só os escolhidos);
--  * regras: guardar dados do doador, recuperar dados pelo e-mail, cancelar pelo código (confirmação por e-mail e anti-robô seguem a
--    política de entrega de CADA agenda e não entram aqui);
--  * textos: mensagem sem agenda aberta e mensagem do comprovante (o aviso de privacidade é o consentimento global);
--  * incorporação: sites autorizados e se o site recebe o aviso de agendamento concluído;
--  * published = false tira a página do ar (listas vazias e novos agendamentos recusados).
-- Aditiva, idempotente e transacional. Rollback: DROP TABLE captacao_pagina_agendamento; remover a ação do lookup (só depois de reverter o código).

BEGIN;
SET LOCAL lock_timeout = '15s';

CREATE TABLE IF NOT EXISTS "captacao_pagina_agendamento" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "published" BOOLEAN NOT NULL DEFAULT true,
    "title" TEXT NOT NULL DEFAULT 'Agende seu atendimento',
    "subtitle" TEXT NOT NULL DEFAULT 'Escolha o serviço, depois a agenda, o dia e o horário que ficam melhor para você.',
    "header_name" TEXT NOT NULL DEFAULT '',
    "logo_url" TEXT,
    "services_mode" TEXT NOT NULL DEFAULT 'all',
    "service_ids" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[],
    "allow_save_data" BOOLEAN NOT NULL DEFAULT true,
    "allow_recover" BOOLEAN NOT NULL DEFAULT true,
    "allow_cancel" BOOLEAN NOT NULL DEFAULT true,
    "empty_message" TEXT NOT NULL DEFAULT 'Novos horários são publicados com frequência. Volte em breve.',
    "receipt_message" TEXT NOT NULL DEFAULT '',
    "embed_domains" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "embed_events" BOOLEAN NOT NULL DEFAULT true,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_by" INTEGER,
    CONSTRAINT "captacao_pagina_agendamento_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "captacao_pagina_agendamento" DROP CONSTRAINT IF EXISTS "captacao_pagina_agendamento_single_check";
ALTER TABLE "captacao_pagina_agendamento" ADD CONSTRAINT "captacao_pagina_agendamento_single_check" CHECK ("id" = 1);
ALTER TABLE "captacao_pagina_agendamento" DROP CONSTRAINT IF EXISTS "captacao_pagina_agendamento_mode_check";
ALTER TABLE "captacao_pagina_agendamento" ADD CONSTRAINT "captacao_pagina_agendamento_mode_check" CHECK ("services_mode" IN ('all', 'selected'));
ALTER TABLE "captacao_pagina_agendamento" DROP CONSTRAINT IF EXISTS "captacao_pagina_agendamento_len_check";
ALTER TABLE "captacao_pagina_agendamento" ADD CONSTRAINT "captacao_pagina_agendamento_len_check"
    CHECK (char_length("title") BETWEEN 3 AND 120 AND char_length("subtitle") <= 240 AND char_length("header_name") <= 80
           AND char_length("empty_message") <= 200 AND char_length("receipt_message") <= 200
           AND ("logo_url" IS NULL OR char_length("logo_url") <= 200000)
           AND cardinality("service_ids") <= 100 AND cardinality("embed_domains") <= 20);

INSERT INTO "captacao_pagina_agendamento" ("id") VALUES (1) ON CONFLICT ("id") DO NOTHING;

INSERT INTO "captacao_audit_actions" ("code") VALUES ('UPDATE_BOOKING_PAGE') ON CONFLICT ("code") DO NOTHING;

COMMIT;
