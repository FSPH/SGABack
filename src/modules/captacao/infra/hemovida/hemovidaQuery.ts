/**
 * Adapter `DoadoresFonte` do SQL Server legado (Hemovida): os doadores ELEGÍVEIS para o sync do espelho. Sem cache (o espelho no
 * Postgres é o cache). numident e nomemae saem do legado só para virar cpfHash (HMAC) e nome da mãe mascarado: nunca são gravados em
 * claro. Situação/dias para retorno não vêm daqui: dependem de
 * hoje e são derivados na leitura do espelho.
 */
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
       D.numident AS documento,
       D.nomemae AS nomemae,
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

/** Erros do driver sobem (o sync loga e grava só o código, nunca a mensagem). */
export const sqlServerDoadoresFonte: DoadoresFonte = {
  async buscar() {
    const pool = await getHemovidaPool();
    const result = await pool.request().query<HemovidaDoacaoRow>(`SET DATEFORMAT ${DATEFORMAT};\n${SQL}`);
    const hasher = cpfHasherFromEnv();
    return (result.recordset as HemovidaDoacaoRow[]).map((r) => paraDoadorOrigem(r, hasher));
  },
};
