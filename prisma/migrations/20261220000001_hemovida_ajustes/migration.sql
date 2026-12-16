-- Módulo Hemovida: ajustes de telefone e registro de contatos (convocação de doadores)

CREATE TABLE "hemovida_ajuste_telefone" (
    "registro"             TEXT        NOT NULL,
    "empresa_operadora_id" INTEGER     NOT NULL,
    "numero"               TEXT        NOT NULL,
    "atualizado_em"        TIMESTAMPTZ(3) NOT NULL DEFAULT now(),

    CONSTRAINT "hemovida_ajuste_telefone_pkey" PRIMARY KEY ("registro", "empresa_operadora_id"),
    CONSTRAINT "hemovida_ajuste_telefone_empresa_fk"
        FOREIGN KEY ("empresa_operadora_id")
        REFERENCES "empresas_operadoras"("id")
        ON DELETE CASCADE
);

CREATE INDEX "hemovida_ajuste_telefone_empresa_idx"
    ON "hemovida_ajuste_telefone"("empresa_operadora_id");

CREATE TABLE "hemovida_contato" (
    "registro"             TEXT        NOT NULL,
    "empresa_operadora_id" INTEGER     NOT NULL,
    "contatado_em"         TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
    "vezes"                INTEGER     NOT NULL DEFAULT 1,

    CONSTRAINT "hemovida_contato_pkey" PRIMARY KEY ("registro", "empresa_operadora_id"),
    CONSTRAINT "hemovida_contato_empresa_fk"
        FOREIGN KEY ("empresa_operadora_id")
        REFERENCES "empresas_operadoras"("id")
        ON DELETE CASCADE
);

CREATE INDEX "hemovida_contato_empresa_idx"
    ON "hemovida_contato"("empresa_operadora_id");
