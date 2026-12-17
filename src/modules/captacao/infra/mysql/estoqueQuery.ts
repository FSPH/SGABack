import { getMysqlPool } from "./mysqlPool.ts";
import type { EstoqueSanguineoRow } from "../../domain/estoque.ts";
import { TtlCache } from "../../../../platform/cache/TtlCache.ts";

const SQL = `SELECT hemocomp, grupoabo, fatorrh FROM View_Estoque_Site`;
const CACHE_MS = 5 * 60_000; // 5 minutos
const cache = new TtlCache<EstoqueSanguineoRow[]>(CACHE_MS);
const CACHE_KEY = "estoque_sanguineo";
const CACHE_OWNER_ID = 0;

export async function queryEstoque(force = false): Promise<EstoqueSanguineoRow[]> {
  if (!force) {
    const cached = cache.get(CACHE_KEY);
    if (cached) return cached;
  }
  const pool = getMysqlPool();
  try {
    const [rows] = await pool.query<EstoqueSanguineoRow[]>(SQL);
    cache.set(CACHE_KEY, CACHE_OWNER_ID, rows);
    return rows;
  } catch (err) {
    const code = (err as { code?: string }).code ?? 'unknown';
    const errno = (err as { errno?: number }).errno ?? '';
    console.error(`[mysql:estoque] falha code=${code} errno=${errno}`);
    if (code === 'ER_NO_SUCH_TABLE') {
      try {
        const [views] = await pool.query<{ Tables_in_db: string; Table_type: string }[]>(
          `SHOW FULL TABLES WHERE Table_type = 'VIEW'`
        );
        const names = (views as Record<string, string>[]).map((v) => Object.values(v)[0]).join(', ');
        console.error(`[mysql:estoque] views disponíveis: ${names}`);
      } catch { /* ignora */ }
    }
    throw err;
  }
}
