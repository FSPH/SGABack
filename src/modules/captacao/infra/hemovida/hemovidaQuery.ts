/**
 * Adapter `DoadoresFonte` do SQL Server legado (Hemovida): os doadores ELEGÍVEIS para o sync do espelho. Sem cache (o espelho no
 * Postgres é o cache). Situação/dias para retorno não vêm daqui: dependem de hoje e são derivados na leitura do espelho.
 * numident e maedoa (nome da mãe) saem em consultas SEPARADAS (uma por coluna) só para virar cpfHash (HMAC) e nome da mãe mascarado; nunca são
 * gravados em claro. Ficam fora da query principal de propósito: se uma coluna falhar (nome/tipo diferente no legado), o sync dos
 * doadores continua e só aquele dado fica sem preencher (cpfHash NULL = não conferido).
 */
import { safeErrorCode } from "../../../../platform/http/logRedact.ts";
import { getHemovidaPool } from "./hemovidaPool.ts";
import type { DoadoresFonte } from "../../application/hemovidaDoadoresPorts.ts";
import { cpfHasherFromEnv } from "./cpfHash.ts";
import { paraDoadorOrigem, type HemovidaDoacaoRow } from "./hemovidaDoacaoRow.ts";

// SQL embutido para evitar leitura de arquivo em disco no bundle de produção (esbuild gera um único index.js).
const SQL = `
SELECT DISTINCT
       D.registro,
       D.doador,
       R.Proxima_Doacao,
       D.dtnasc,
       D.celular,
       Q.Ndoacao,
       V.Ndoacao AS doacao365,
       I.grupoabo,
       I.fatorrh,
       DO.dtatend,
       U.Ultima_Doacao
FROM dbo.doador D
     INNER JOIN dbo.doacao DO
             ON D.registro = DO.doador
     INNER JOIN dbo.sorolog S
             ON DO.doacao = S.doacao
     INNER JOIN dbo.imunohe I
             ON DO.doacao = I.doacao
     INNER JOIN dbo.Qtddoacao Q
             ON D.registro = Q.doador
     INNER JOIN dbo.atendim A
             ON DO.dtatend = A.dtatend
            AND DO.senha   = A.senha
     INNER JOIN dbo.ULTIMA_DOACAO U
             ON DO.senha   = U.senha
            AND DO.dtatend = U.dtatend
     INNER JOIN dbo.triagem T
             ON A.dtatend = T.dtatend
            AND A.senha   = T.senha
     LEFT JOIN dbo.positivo P
            ON D.registro = P.doador
     LEFT JOIN dbo.VW_Doacoes_12meses V
            ON D.registro = V.doador
     LEFT JOIN dbo.VW_InaptoTriagem IT
            ON D.registro = IT.doador
     CROSS APPLY (
         SELECT CASE
                    WHEN D.sexo = 'F' THEN DATEADD(DAY, 91, U.Ultima_Doacao)
                    ELSE DATEADD(DAY, 61, U.Ultima_Doacao)
                END AS Proxima_Doacao
     ) R
WHERE I.resultado = 'liberado'
  AND S.resultado = 'LIBERADO'
  AND D.dtnasc > CONVERT(DATE, '19600101', 112)
  AND CAST(U.Ultima_Doacao AS DATE) < CAST(GETDATE() AS DATE)
  AND (IT.data_lib_triagem >= CAST(GETDATE() AS DATE) OR IT.data_lib_triagem IS NULL)
  AND P.situacao IS NULL
  AND D.celular IS NOT NULL
  AND U.Ultima_Doacao >= CONVERT(DATE, '20220101', 112)
ORDER BY DO.dtatend;
`;
const DATEFORMAT = process.env.HEMOVIDA_DB_DATEFORMAT ?? "dmy";

type Pool = Awaited<ReturnType<typeof getHemovidaPool>>;

/** Colunas lidas à parte (nome fixo no código, nunca vindo de entrada). */
type ColunaIdentidade = "numident" | "maedoa";

/**
 * registro -> valor de UMA coluna de dbo.doador. CAST para NVARCHAR (compara e mantém acentos, aceita text/ntext). Falha => null e
 * só o código do erro no log: o sync dos doadores não depende disto.
 */
async function lerColuna(pool: Pool, coluna: ColunaIdentidade): Promise<Map<string, string> | null> {
  try {
    const r = await pool
      .request()
      .query<{ registro: string | number; valor: string | null }>(
        `SELECT D.registro, CAST(D.${coluna} AS NVARCHAR(200)) AS valor FROM dbo.doador D WHERE D.${coluna} IS NOT NULL`,
      );
    const mapa = new Map<string, string>();
    for (const linha of r.recordset) if (linha.valor) mapa.set(String(linha.registro), linha.valor);
    return mapa;
  } catch (err) {
    console.warn(`[hemovidaSync] coluna ${coluna} indisponível no legado: ${safeErrorCode(err, "ERRO_COLUNA")}`);
    return null;
  }
}

/** Erros do driver sobem (o sync loga e grava só o código, nunca a mensagem). */
export const sqlServerDoadoresFonte: DoadoresFonte = {
  async buscar() {
    const pool = await getHemovidaPool();
    const result = await pool.request().query<HemovidaDoacaoRow>(`SET DATEFORMAT ${DATEFORMAT};\n${SQL}`);
    const rows = result.recordset as HemovidaDoacaoRow[];
    const [documentos, maes] = await Promise.all([lerColuna(pool, "numident"), lerColuna(pool, "maedoa")]);
    // Sem a coluna do CPF não dá para saber quem tem CPF: nada de hash (NULL = não conferido), em vez de "sem CPF" para todos.
    const hasher = documentos ? cpfHasherFromEnv() : null;
    return rows.map((r) => {
      const chave = String(r.registro);
      return paraDoadorOrigem({ ...r, documento: documentos?.get(chave) ?? null, nomemae: maes?.get(chave) ?? null }, hasher);
    });
  },
};
