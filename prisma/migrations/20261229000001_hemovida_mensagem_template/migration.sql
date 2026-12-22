-- Hemovida: textos de WhatsApp personalizáveis por empresa (domain/hemovidaMensagemTemplate.ts).
--  * hemovida_mensagem_template: 1 linha por empresa, criada sob demanda ao salvar o 1º texto; null = padrão fixo do código.
--  * convocacao_texto (convocação por estoque crítico) e resposta_sim_texto (resposta SIM com o link de agendamento).
--  * CHECK de tamanho (<=1000, a validação de variável/caractere invisível é na aplicação, não no banco).
--  * 1 ação de auditoria nova no lookup captacao_audit_actions (UPDATE_MENSAGEM_TEMPLATE).
-- Aditiva, idempotente, transacional.
-- Rollback: DROP TABLE "hemovida_mensagem_template"; (a ação de auditoria pode ficar: lookup sem efeito colateral).

BEGIN;
SET LOCAL lock_timeout = '15s';

CREATE TABLE IF NOT EXISTS "hemovida_mensagem_template" (
    "id"                   SERIAL         NOT NULL,
    "empresa_operadora_id" INTEGER        NOT NULL,
    "convocacao_texto"     TEXT,
    "resposta_sim_texto"   TEXT,
    "atualizado_em"        TIMESTAMPTZ(3) NOT NULL DEFAULT now(),

    CONSTRAINT "hemovida_mensagem_template_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "hemovida_mensagem_template_convocacao_len_check" CHECK (char_length("convocacao_texto") <= 1000),
    CONSTRAINT "hemovida_mensagem_template_resposta_sim_len_check" CHECK (char_length("resposta_sim_texto") <= 1000),
    CONSTRAINT "hemovida_mensagem_template_empresa_operadora_id_fkey"
        FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "hemovida_mensagem_template_empresa_operadora_id_key"
    ON "hemovida_mensagem_template"("empresa_operadora_id");

-- Ação de auditoria da edição dos textos (idempotente).
INSERT INTO "captacao_audit_actions" ("code") VALUES ('UPDATE_MENSAGEM_TEMPLATE') ON CONFLICT ("code") DO NOTHING;

COMMIT;
