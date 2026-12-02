-- Captação: "Dados pedidos ao doador" na campanha (valor inicial das agendas geradas).
-- ADITIVA e idempotente (ADD COLUMN IF NOT EXISTS; CHECK recriada com DROP ... IF EXISTS). Sem default e sem backfill:
-- NULL = a campanha não define (as agendas geradas usam o padrão da agenda). Não edita migrations anteriores nem apaga dados.
-- APLICAR ANTES do código novo (o código novo lê/grava captacao_campanhas.required_fields). O código antigo continua
-- funcionando com a migration aplicada (ignora a coluna). Sem enum nativo: JSONB + CHECK (banco novo e prod iguais).
--   captacao_campanhas.required_fields: JSON objeto { phone?, cpf?, birthDate? } com modos REQUIRED | OPTIONAL | OFF
--     (mesmo formato de captacao_agendas.required_fields). É só PREFILL do formulário de geração de agenda: NÃO restringe a
--     agenda e agendas já geradas não mudam. O conteúdo é validado no Zod (RequiredFieldsSchema); o banco só garante objeto.
-- Reversão (manual, se preciso; o código novo precisa estar desfeito antes):
--   ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_required_fields_check";
--   ALTER TABLE "captacao_campanhas" DROP COLUMN IF EXISTS "required_fields";

ALTER TABLE "captacao_campanhas" ADD COLUMN IF NOT EXISTS "required_fields" JSONB;

ALTER TABLE "captacao_campanhas" DROP CONSTRAINT IF EXISTS "captacao_campanhas_required_fields_check";
ALTER TABLE "captacao_campanhas" ADD CONSTRAINT "captacao_campanhas_required_fields_check"
    CHECK ("required_fields" IS NULL OR jsonb_typeof("required_fields") = 'object');
