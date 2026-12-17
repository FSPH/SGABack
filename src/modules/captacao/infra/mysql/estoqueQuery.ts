import { getMysqlPool } from "./mysqlPool.ts";
import type { EstoqueSanguineoRow } from "../../domain/estoque.ts";
import { TtlCache } from "../../../../platform/cache/TtlCache.ts";

const SQL = `SELECT hemocomp, grupoabo, fatorrh FROM view_interface_estoque`;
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
    if (code === 'ER_BAD_FIELD_ERROR') {
      try {
        const [cols] = await pool.query<Record<string, unknown>[]>(`DESCRIBE view_interface_estoque`);
        console.error(`[mysql:estoque] colunas: ${(cols as Record<string, unknown>[]).map((c) => c['Field']).join(', ')}`);
      } catch { /* ignora */ }
    }
    throw err;
  }
}
