-- Hemovida: espelho (Postgres) dos doadores elegíveis do SQL Server legado, para a tela de doadores e a convocação não consultarem
-- o legado a cada request.
--  * hemovida_doador_espelho: um doador por registro (GLOBAL: base compartilhada entre empresas, sem empresa_operadora_id).
--    Minimização (LGPD): SEM documento (numident). Situação de retorno, dias para retorno e idade não são gravados (derivados na leitura).
--    conteudo_hash = hash dos campos gravados (o sync só reescreve a linha que mudou).
--  * hemovida_doador_sync_estado: linha única (id = 1, CHECK) com o lease da rodada em curso e o frescor (ultimo_sucesso_em).
--  * hemovida_doador_sync_execucao: log append-only das rodadas (só contadores e código de erro; o job apaga as com mais de 30 dias).
--  * pg_trgm: o índice GIN trigram de "busca" só é criado se a extensão existir/puder ser criada. Sem ela (ambiente sem permissão),
--    a migration NÃO falha: emite WARNING e a busca do app continua funcionando por ILIKE, só que sem índice dedicado.
-- Nomes de índice/constraint explícitos (<= 63 caracteres), iguais aos `map:` do schema.prisma.
-- Aditiva, idempotente e transacional.
-- Rollback (manual, só depois de reverter o código): DROP TABLE "hemovida_doador_sync_execucao"; DROP TABLE "hemovida_doador_sync_estado";
--   DROP TABLE "hemovida_doador_espelho"; (a extensão pg_trgm pode ficar: não tem dado.)

BEGIN;
SET LOCAL lock_timeout = '15s';

DO $$
BEGIN
    CREATE EXTENSION IF NOT EXISTS pg_trgm;
EXCEPTION WHEN insufficient_privilege OR feature_not_supported OR undefined_file THEN
    RAISE WARNING 'pg_trgm indisponível (%): a busca de doadores usa ILIKE sem índice trigram', SQLERRM;
END $$;

CREATE TABLE IF NOT EXISTS "hemovida_doador_espelho" (
    "registro"           TEXT           NOT NULL,
    "nome"               TEXT           NOT NULL,
    "data_nascimento"    DATE,
    "tipo_sanguineo"     TEXT           NOT NULL,
    "doacoes"            INTEGER        NOT NULL,
    "doacoes_365"        INTEGER        NOT NULL,
    "ultima_doacao"      DATE,
    "proxima_doacao"     DATE,
    "telefone_original"  TEXT           NOT NULL,
    "telefone_numero"    TEXT           NOT NULL,
    "telefone_formatado" TEXT           NOT NULL,
    "telefone_status"    TEXT           NOT NULL,
    "telefone_motivo"    TEXT           NOT NULL,
    "whatsapp"           TEXT           NOT NULL,
    "ddd"                TEXT           NOT NULL,
    "busca"              TEXT           NOT NULL,
    "conteudo_hash"      TEXT           NOT NULL,
    "atualizado_em"      TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hemovida_doador_espelho_pkey" PRIMARY KEY ("registro"),
    CONSTRAINT "hemovida_doador_espelho_telefone_status_check"
        CHECK ("telefone_status" IN ('ok', 'corrigido', 'fixo', 'invalido'))
);

CREATE INDEX IF NOT EXISTS "hemovida_doador_espelho_tipo_proxima_idx"
    ON "hemovida_doador_espelho"("tipo_sanguineo", "proxima_doacao");
CREATE INDEX IF NOT EXISTS "hemovida_doador_espelho_proxima_idx"
    ON "hemovida_doador_espelho"("proxima_doacao");
CREATE INDEX IF NOT EXISTS "hemovida_doador_espelho_ddd_idx"
    ON "hemovida_doador_espelho"("ddd");
CREATE INDEX IF NOT EXISTS "hemovida_doador_espelho_nome_registro_idx"
    ON "hemovida_doador_espelho"("nome", "registro");

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
        EXECUTE 'CREATE INDEX IF NOT EXISTS "hemovida_doador_espelho_busca_trgm_idx" '
             || 'ON "hemovida_doador_espelho" USING GIN ("busca" gin_trgm_ops)';
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS "hemovida_doador_sync_estado" (
    "id"                    SMALLINT       NOT NULL,
    "lease_ate"             TIMESTAMPTZ(3),
    "execucao_atual_id"     BIGINT,
    "ultima_tentativa_em"   TIMESTAMPTZ(3),
    "ultimo_sucesso_em"     TIMESTAMPTZ(3),
    "ultimo_status"         TEXT,
    "ultimo_erro_codigo"    TEXT,
    "total_registros"       INTEGER        NOT NULL DEFAULT 0,
    "falhas_consecutivas"   INTEGER        NOT NULL DEFAULT 0,
    "ultimo_sync_manual_em" TIMESTAMPTZ(3),
    "updated_at"            TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hemovida_doador_sync_estado_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "hemovida_doador_sync_estado_id_check" CHECK ("id" = 1),
    CONSTRAINT "hemovida_doador_sync_estado_ultimo_status_check"
        CHECK ("ultimo_status" IS NULL OR "ultimo_status" IN ('SUCESSO', 'FALHA', 'ABORTADO'))
);

CREATE TABLE IF NOT EXISTS "hemovida_doador_sync_execucao" (
    "id"                        BIGSERIAL      NOT NULL,
    "origem"                    TEXT           NOT NULL,
    "status"                    TEXT           NOT NULL,
    "solicitado_por_user_id"    INTEGER,
    "solicitado_por_empresa_id" INTEGER,
    "iniciado_em"               TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finalizado_em"             TIMESTAMPTZ(3),
    "duracao_ms"                INTEGER,
    "lidos_origem"              INTEGER        NOT NULL DEFAULT 0,
    "unicos"                    INTEGER        NOT NULL DEFAULT 0,
    "inseridos"                 INTEGER        NOT NULL DEFAULT 0,
    "atualizados"               INTEGER        NOT NULL DEFAULT 0,
    "removidos"                 INTEGER        NOT NULL DEFAULT 0,
    "inalterados"               INTEGER        NOT NULL DEFAULT 0,
    "erro_codigo"               TEXT,

    CONSTRAINT "hemovida_doador_sync_execucao_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "hemovida_doador_sync_execucao_origem_check" CHECK ("origem" IN ('AGENDADO', 'MANUAL', 'CLI')),
    CONSTRAINT "hemovida_doador_sync_execucao_status_check"
        CHECK ("status" IN ('EM_ANDAMENTO', 'SUCESSO', 'FALHA', 'ABORTADO')),
    CONSTRAINT "hemovida_doador_sync_execucao_solicitado_por_user_id_fkey"
        FOREIGN KEY ("solicitado_por_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "hemovida_doador_sync_execucao_solicitado_por_empresa_id_fkey"
        FOREIGN KEY ("solicitado_por_empresa_id") REFERENCES "empresas_operadoras"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "hemovida_doador_sync_execucao_iniciado_idx"
    ON "hemovida_doador_sync_execucao"("iniciado_em" DESC);

-- Linha única do estado (nunca sincronizou: ultimo_sucesso_em NULL => a convocação fica bloqueada até o 1º sync).
INSERT INTO "hemovida_doador_sync_estado" ("id") VALUES (1) ON CONFLICT DO NOTHING;

COMMIT;
