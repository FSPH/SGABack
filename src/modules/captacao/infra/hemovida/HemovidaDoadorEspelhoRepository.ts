/**
 * Espelho de doadores no Postgres (tabela GLOBAL hemovida_doador_espelho): escrita do sync e leitura da tela/convocação.
 *  - substituirTudo: UMA transação com advisory lock transacional (pg_try_advisory_xact_lock: liberado no COMMIT/ROLLBACK, então
 *    funciona com o pool do Prisma, ao contrário de lock de sessão), staging em tabela temporária (unnest em lotes), upsert por hash
 *    de conteúdo (linha igual não é reescrita) e remoção de quem não veio. Timeout explícito: o padrão do Prisma (5 s) não basta.
 *  - listar: pré-filtro em SQL (superconjunto; o filtro exato é da aplicação). Busca por ILIKE em `busca` (índice trigram se houver).
 *    ORDER BY "registro" (PK, único): ordem determinística, então o corte pelo teto de destinatários no modo TODOS da convocação
 *    não depende da ordem física das linhas (prévia e envio real cortam os mesmos doadores para o mesmo conteúdo).
 */
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { db } from "../../../../platform/db/prisma.ts";
import type { RegistroEspelho } from "../../domain/hemovidaDoador.ts";
import {
  EspelhoOcupadoError,
  type EspelhoReader,
  type EspelhoWriter,
  type FiltroEspelho,
  type ResultadoEscrita,
} from "../../application/hemovidaDoadoresPorts.ts";

/** Chave do advisory lock da escrita do espelho (única no sistema). */
export const ESPELHO_LOCK_KEY = 7401;
export const LOTE_STAGING = 5000;
/** A rodada inteira (staging + upsert + delete) de dezenas de milhares de linhas; maxWait = espera por conexão do pool. */
const TX_OPTS = { timeout: 120_000, maxWait: 10_000 } as const;

/** Hash dos campos gravados (ordem fixa): a linha só é reescrita quando algo muda. */
export function conteudoHash(r: RegistroEspelho): string {
  return createHash("sha256")
    .update(JSON.stringify([
      r.nome, r.dtNasc, r.tipoSanguineo, r.doacoes, r.doacoes365, r.ultimaDoacao, r.proximaDoacao,
      r.telefoneOriginal, r.telefoneNumero, r.telefoneFormatado, r.telefoneStatus, r.telefoneMotivo, r.whatsapp, r.ddd, r.busca,
      r.cpfHash ?? null, r.maeMascarada ?? null,
    ]))
    .digest("hex");
}

const COLUNAS = Prisma.raw(`"registro", "nome", "data_nascimento", "tipo_sanguineo", "doacoes", "doacoes_365", "ultima_doacao",
  "proxima_doacao", "telefone_original", "telefone_numero", "telefone_formatado", "telefone_status", "telefone_motivo", "whatsapp",
  "ddd", "busca", "cpf_hash", "mae_mascarada", "conteudo_hash", "atualizado_em"`);

const ATUALIZAVEIS = ["nome", "data_nascimento", "tipo_sanguineo", "doacoes", "doacoes_365", "ultima_doacao", "proxima_doacao",
  "telefone_original", "telefone_numero", "telefone_formatado", "telefone_status", "telefone_motivo", "whatsapp", "ddd", "busca",
  "cpf_hash", "mae_mascarada", "conteudo_hash", "atualizado_em"];
const SET_EXCLUDED = Prisma.raw(ATUALIZAVEIS.map((c) => `"${c}" = EXCLUDED."${c}"`).join(", "));

function loteStaging(tx: Prisma.TransactionClient, lote: readonly RegistroEspelho[], agora: Date) {
  const col = <K extends keyof RegistroEspelho>(k: K) => lote.map((r) => r[k]);
  return tx.$executeRaw`
    INSERT INTO "hemovida_doador_staging" (${COLUNAS})
    SELECT u.*, ${agora}::timestamptz FROM unnest(
      ${col("registro")}::text[], ${col("nome")}::text[], ${col("dtNasc")}::text[]::date[], ${col("tipoSanguineo")}::text[],
      ${col("doacoes")}::int[], ${col("doacoes365")}::int[], ${col("ultimaDoacao")}::text[]::date[], ${col("proximaDoacao")}::text[]::date[],
      ${col("telefoneOriginal")}::text[], ${col("telefoneNumero")}::text[], ${col("telefoneFormatado")}::text[], ${col("telefoneStatus")}::text[],
      ${col("telefoneMotivo")}::text[], ${col("whatsapp")}::text[], ${col("ddd")}::text[], ${col("busca")}::text[],
      ${lote.map((r) => r.cpfHash ?? null)}::text[], ${lote.map((r) => r.maeMascarada ?? null)}::text[],
      ${lote.map(conteudoHash)}::text[]
    ) AS u`;
}

/** Escapa curingas do LIKE (o padrão de escape do Postgres é a barra invertida). */
const escaparLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

type LinhaEspelho = Omit<RegistroEspelho, "telefoneStatus"> & { telefoneStatus: string };

export const hemovidaDoadorEspelhoRepository: EspelhoWriter & EspelhoReader = {
  substituirTudo(registros, agora): Promise<ResultadoEscrita> {
    return db().$transaction(async (tx) => {
      const [lock] = await tx.$queryRaw<{ ok: boolean }[]>`SELECT pg_try_advisory_xact_lock(${ESPELHO_LOCK_KEY}::bigint) AS "ok"`;
      if (!lock?.ok) throw new EspelhoOcupadoError();

      await tx.$executeRaw`CREATE TEMP TABLE "hemovida_doador_staging" (LIKE "hemovida_doador_espelho" INCLUDING DEFAULTS) ON COMMIT DROP`;
      for (let i = 0; i < registros.length; i += LOTE_STAGING) await loteStaging(tx, registros.slice(i, i + LOTE_STAGING), agora);
      await tx.$executeRaw`ANALYZE "hemovida_doador_staging"`;

      const [up] = await tx.$queryRaw<{ inseridos: bigint; atualizados: bigint }[]>`
        WITH up AS (
          INSERT INTO "hemovida_doador_espelho" (${COLUNAS})
          SELECT ${COLUNAS} FROM "hemovida_doador_staging"
          ON CONFLICT ("registro") DO UPDATE SET ${SET_EXCLUDED}
          WHERE "hemovida_doador_espelho"."conteudo_hash" IS DISTINCT FROM EXCLUDED."conteudo_hash"
          RETURNING (xmax = 0) AS "inserido"
        )
        SELECT count(*) FILTER (WHERE "inserido") AS "inseridos", count(*) FILTER (WHERE NOT "inserido") AS "atualizados" FROM up`;
      const removidos = await tx.$executeRaw`
        DELETE FROM "hemovida_doador_espelho" e
        WHERE NOT EXISTS (SELECT 1 FROM "hemovida_doador_staging" s WHERE s."registro" = e."registro")`;

      const inseridos = Number(up?.inseridos ?? 0);
      const atualizados = Number(up?.atualizados ?? 0);
      return { inseridos, atualizados, removidos, inalterados: registros.length - inseridos - atualizados };
    }, TX_OPTS);
  },

  async contar() {
    const [row] = await db().$queryRaw<{ n: bigint }[]>`SELECT count(*) AS "n" FROM "hemovida_doador_espelho"`;
    return Number(row?.n ?? 0);
  },

  async listar(filtro: FiltroEspelho = {}) {
    const conds: Prisma.Sql[] = [];
    if (filtro.tipos && filtro.tipos.length > 0) conds.push(Prisma.sql`"tipo_sanguineo" = ANY(${[...filtro.tipos]}::text[])`);
    if (filtro.registros) conds.push(Prisma.sql`"registro" = ANY(${[...filtro.registros]}::text[])`);
    if (filtro.proximaAte != null || filtro.proximaApos != null) {
      const faixa = [Prisma.sql`"proxima_doacao" IS NOT NULL`];
      if (filtro.proximaAte != null) faixa.push(Prisma.sql`"proxima_doacao" <= ${filtro.proximaAte}::date`);
      if (filtro.proximaApos != null) faixa.push(Prisma.sql`"proxima_doacao" > ${filtro.proximaApos}::date`);
      const dentro = Prisma.join(faixa, " AND ");
      conds.push(filtro.semProxima ? Prisma.sql`((${dentro}) OR "proxima_doacao" IS NULL)` : Prisma.sql`(${dentro})`);
    }
    if (filtro.busca || filtro.ddd) {
      const texto: Prisma.Sql[] = [];
      if (filtro.busca) texto.push(Prisma.sql`"busca" ILIKE ${`%${escaparLike(filtro.busca)}%`}`);
      if (filtro.ddd) texto.push(Prisma.sql`"ddd" LIKE ${`${escaparLike(filtro.ddd)}%`}`);
      const sempre = filtro.sempreIncluir ?? [];
      conds.push(Prisma.sql`((${Prisma.join(texto, " AND ")}) OR "registro" = ANY(${[...sempre]}::text[]))`);
    }
    const where = conds.length > 0 ? Prisma.sql`WHERE ${Prisma.join(conds, " AND ")}` : Prisma.empty;
    const rows = await db().$queryRaw<LinhaEspelho[]>`
      SELECT "registro", "nome", to_char("data_nascimento", 'YYYY-MM-DD') AS "dtNasc", "tipo_sanguineo" AS "tipoSanguineo",
             "doacoes", "doacoes_365" AS "doacoes365", to_char("ultima_doacao", 'YYYY-MM-DD') AS "ultimaDoacao",
             to_char("proxima_doacao", 'YYYY-MM-DD') AS "proximaDoacao", "telefone_original" AS "telefoneOriginal",
             "telefone_numero" AS "telefoneNumero", "telefone_formatado" AS "telefoneFormatado", "telefone_status" AS "telefoneStatus",
             "telefone_motivo" AS "telefoneMotivo", "whatsapp", "ddd", "busca"
      FROM "hemovida_doador_espelho" ${where}
      ORDER BY "registro"`;
    return rows as RegistroEspelho[];
  },
};

/** Candidato da aptidão por tempo: só o necessário (nunca CPF em claro nem nome da mãe completo). */
export interface CandidatoEspelho {
  registro: string;
  nome: string;
  dtNasc: string | null;
  proximaDoacao: string | null;
  cpfHash: string | null;
  maeMascarada: string | null;
}

/** Doadores do espelho com a data de nascimento exata (índice dedicado): poucas linhas por dia de nascimento. */
export async function buscarCandidatosPorNascimento(dtNasc: string): Promise<CandidatoEspelho[]> {
  return db().$queryRaw<CandidatoEspelho[]>`
    SELECT "registro", "nome", to_char("data_nascimento", 'YYYY-MM-DD') AS "dtNasc",
           to_char("proxima_doacao", 'YYYY-MM-DD') AS "proximaDoacao", "cpf_hash" AS "cpfHash", "mae_mascarada" AS "maeMascarada"
    FROM "hemovida_doador_espelho"
    WHERE "data_nascimento" = ${dtNasc}::date
    ORDER BY "registro"`;
}
