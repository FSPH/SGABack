import { getHemovidaPool } from "./hemovidaPool.ts";
import type { HemovidaDoacaoRow } from "../../domain/hemovida.ts";
import { TtlCache } from "../../../../platform/cache/TtlCache.ts";
import type { DoadoresFonte } from "../../application/hemovidaDoadoresPorts.ts";
import { paraDoadorOrigem, type HemovidaDoacaoRow as LinhaLegado } from "./hemovidaDoacaoRow.ts";

// SQL embutido para evitar leitura de arquivo em disco no bundle de produção (esbuild gera um único index.js).
const SQL = `
SELECT DISTINCT
       D.registro,
       D.doador,
       R.Proxima_Doacao,
       D.numident AS documento,
       D.dtnasc,
       D.celular,
       Q.Ndoacao,
       V.Ndoacao AS doacao365,
       I.grupoabo,
       I.fatorrh,
       DO.dtatend,
       U.Ultima_Doacao,
       DATEDIFF(DAY, CAST(GETDATE() AS DATE), CAST(R.Proxima_Doacao AS DATE)) AS Dias_Para_Retorno,
       CASE
           WHEN CAST(R.Proxima_Doacao AS DATE) <= CAST(GETDATE() AS DATE)
                THEN 'INTERVALO CUMPRIDO'
           WHEN CAST(R.Proxima_Doacao AS DATE) <= DATEADD(DAY, 7, CAST(GETDATE() AS DATE))
                THEN 'PROXIMO DO RETORNO'
           ELSE 'AGUARDANDO INTERVALO'
       END AS Situacao_Retorno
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
const CACHE_MS = parseInt(process.env.HEMOVIDA_CACHE_MINUTOS ?? "10", 10) * 60_000;

const cache = new TtlCache<HemovidaDoacaoRow[]>(CACHE_MS);
const CACHE_KEY = "hemovida_doadores";
const CACHE_OWNER_ID = 0; // módulo-nível (não é por usuário/empresa)

export async function queryDoadores(force = false): Promise<HemovidaDoacaoRow[]> {
  if (!force) {
    const cached = cache.get(CACHE_KEY);
    if (cached) return cached;
  }
  const pool = await getHemovidaPool();
  const result = await pool.request().query<HemovidaDoacaoRow>(`SET DATEFORMAT ${DATEFORMAT};\n${SQL}`);
  const rows = result.recordset as HemovidaDoacaoRow[];
  cache.set(CACHE_KEY, CACHE_OWNER_ID, rows);
  return rows;
}

export function invalidateCache(): void {
  cache.deleteOwner(CACHE_OWNER_ID);
}

/** Adapter da fonte do sync: lê o legado SEM cache (o espelho é o cache). Erros do driver sobem (o sync loga só o código). */
export const sqlServerDoadoresFonte: DoadoresFonte = {
  async buscar() {
    const pool = await getHemovidaPool();
    const result = await pool.request().query<LinhaLegado>(`SET DATEFORMAT ${DATEFORMAT};\n${SQL}`);
    return (result.recordset as LinhaLegado[]).map(paraDoadorOrigem);
  },
};
