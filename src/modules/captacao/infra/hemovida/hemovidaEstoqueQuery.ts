import { getHemovidaPool } from "./hemovidaPool.ts";

export interface VwestoqueTotal {
  qrupoabo: string;
  fatorrh: string;
  bolsas: number;
  updated: Date | null;
}

/** Conta bolsas não-vencidas por grupo+Rh a partir de dbo.vwestoque (SQL Server Hemovida). */
export async function queryVwestoque(): Promise<VwestoqueTotal[]> {
  const pool = await getHemovidaPool();
  const result = await pool
    .request()
    .query<VwestoqueTotal>(`
      SELECT
        qrupoabo,
        fatorrh,
        COUNT(*) AS bolsas,
        MAX([Data Coleta]) AS updated
      FROM dbo.vwestoque
      WHERE CAST(Vencimento AS DATE) >= CAST(GETDATE() AS DATE)
      GROUP BY qrupoabo, fatorrh
    `);
  return result.recordset;
}
