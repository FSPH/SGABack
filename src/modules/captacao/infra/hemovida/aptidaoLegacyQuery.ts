/**
 * Consulta PONTUAL ao legado (Hemovida) para a aptidão por tempo do agendamento público: um único nascimento por vez, parametrizado.
 * Separada do sync do espelho de propósito: o espelho não guarda documento nem nome da mãe (minimização), e aqui só trafegam
 * os poucos cadastros daquele dia de nascimento, nunca a base inteira. Nada é cacheado nem logado.
 */
import sql from "mssql";
import { getHemovidaPool } from "./hemovidaPool.ts";

export interface AptidaoLegadoRow {
  registro: string | number;
  doador: string | null;
  dtnasc: Date | null;
  documento: string | null;
  nomemae: string | null;
  Ultima_Doacao: Date | null;
  Proxima_Doacao: Date | null;
}

const SQL = `
SELECT D.registro,
       D.doador,
       D.dtnasc,
       D.numident AS documento,
       D.nomemae AS nomemae,
       U.Ultima_Doacao,
       CASE WHEN D.sexo = 'F' THEN DATEADD(DAY, 91, U.Ultima_Doacao)
            ELSE DATEADD(DAY, 61, U.Ultima_Doacao) END AS Proxima_Doacao
FROM dbo.doador D
     INNER JOIN dbo.doacao DO ON D.registro = DO.doador
     INNER JOIN dbo.ULTIMA_DOACAO U ON DO.senha = U.senha AND DO.dtatend = U.dtatend
WHERE D.dtnasc = @nasc
`;

/** `nascimento` = AAAA-MM-DD já validado pelo schema. */
export async function buscarPorNascimento(nascimento: string): Promise<AptidaoLegadoRow[]> {
  const pool = await getHemovidaPool();
  const result = await pool.request().input("nasc", sql.Date, new Date(`${nascimento}T00:00:00Z`)).query<AptidaoLegadoRow>(SQL);
  return result.recordset as AptidaoLegadoRow[];
}
