import { getHemovidaPool } from "./hemovidaPool.ts";

export interface VwestoqueTotal {
  grupoabo: string;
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
        grupoabo,
        fatorrh,
        COUNT(*) AS bolsas,
        MAX(Vencimento) AS updated
      FROM dbo.vwestoque
      WHERE CAST(Vencimento AS DATE) >= CAST(GETDATE() AS DATE)
      GROUP BY grupoabo, fatorrh
    `);
  return result.recordset;
}
