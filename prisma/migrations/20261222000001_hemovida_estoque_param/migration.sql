-- Hemovida: parâmetros das faixas de estoque por empresa (substitui tb_interface_params do MySQL fsph_cms).
--  * hemovida_estoque_param: 8 linhas por empresa (A/B/AB/O x +/-); fatorrh canônico '+'/'-'. Sem dado pessoal.
--  * Seed de defaults genéricos para as empresas existentes (os valores reais vêm de scripts/import-estoque-params-mysql.ts).
--  * 1 ação de auditoria nova no lookup captacao_audit_actions (UPDATE_STOCK_PARAMS).
-- Aditiva, idempotente, transacional. Defaults: emergencia=0, critico=1-5, alerta=6-10, ideal=11, min=1.
-- Rollback: DROP TABLE "hemovida_estoque_param"; (a ação de auditoria pode ficar: lookup sem efeito colateral).

BEGIN;
SET LOCAL lock_timeout = '15s';

CREATE TABLE IF NOT EXISTS "hemovida_estoque_param" (
    "id"                   SERIAL         NOT NULL,
    "empresa_operadora_id" INTEGER        NOT NULL,
    "grupoabo"             TEXT           NOT NULL,
    "fatorrh"              TEXT           NOT NULL,
    "estoque_min"          INTEGER        NOT NULL DEFAULT 1,
    "estoque_emergencia"   DECIMAL(10,2)  NOT NULL DEFAULT 0,
    "estoque_critico_min"  DECIMAL(10,2)  NOT NULL DEFAULT 1,
    "estoque_critico_max"  DECIMAL(10,2)  NOT NULL DEFAULT 5,
    "estoque_alerta_min"   DECIMAL(10,2)  NOT NULL DEFAULT 6,
    "estoque_alerta_max"   DECIMAL(10,2)  NOT NULL DEFAULT 10,
    "estoque_ideal"        DECIMAL(10,2)  NOT NULL DEFAULT 11,
    "atualizado_em"        TIMESTAMPTZ(3) NOT NULL DEFAULT now(),

    CONSTRAINT "hemovida_estoque_param_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "hemovida_estoque_param_grupoabo_check" CHECK ("grupoabo" IN ('A', 'B', 'AB', 'O')),
    CONSTRAINT "hemovida_estoque_param_fatorrh_check"  CHECK ("fatorrh" IN ('+', '-')),
    CONSTRAINT "hemovida_estoque_param_nao_negativo_check" CHECK (
        "estoque_min" >= 0 AND "estoque_emergencia" >= 0),
    CONSTRAINT "hemovida_estoque_param_ordem_check" CHECK (
        "estoque_emergencia"  <= "estoque_critico_min" AND
        "estoque_critico_min" <= "estoque_critico_max" AND
        "estoque_critico_max" <= "estoque_alerta_min"  AND
        "estoque_alerta_min"  <= "estoque_alerta_max"  AND
        "estoque_alerta_max"  <= "estoque_ideal"),
    CONSTRAINT "hemovida_estoque_param_empresa_operadora_id_fkey"
        FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "hemovida_estoque_param_empresa_tipo_key"
    ON "hemovida_estoque_param"("empresa_operadora_id", "grupoabo", "fatorrh");

-- Seed de defaults para empresas já existentes (idempotente: ON CONFLICT DO NOTHING).
INSERT INTO "hemovida_estoque_param"
    ("empresa_operadora_id", "grupoabo", "fatorrh", "estoque_min", "estoque_emergencia",
     "estoque_critico_min", "estoque_critico_max", "estoque_alerta_min", "estoque_alerta_max", "estoque_ideal")
SELECT e."id", t."grupoabo", t."fatorrh", 1, 0, 1, 5, 6, 10, 11
  FROM "empresas_operadoras" e
 CROSS JOIN (VALUES ('A','+'),('A','-'),('B','+'),('B','-'),('AB','+'),('AB','-'),('O','+'),('O','-'))
       AS t("grupoabo", "fatorrh")
ON CONFLICT ("empresa_operadora_id", "grupoabo", "fatorrh") DO NOTHING;

-- Ação de auditoria da edição dos parâmetros (idempotente).
INSERT INTO "captacao_audit_actions" ("code") VALUES ('UPDATE_STOCK_PARAMS') ON CONFLICT ("code") DO NOTHING;

COMMIT;
