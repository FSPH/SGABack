import { getMysqlPool } from "./mysqlPool.ts";
import type { EstoqueSanguineoRow } from "../../domain/estoque.ts";
import { TtlCache } from "../../../../platform/cache/TtlCache.ts";

const SQL = `SELECT * FROM view_interface_estoque`;
const CACHE_MS = 5 * 60_000;
const cache = new TtlCache<EstoqueSanguineoRow[]>(CACHE_MS);
const CACHE_KEY = "estoque_sanguineo";
const CACHE_OWNER_ID = 0;

/** Invalida o cache do estoque (chamar após salvar tb_interface_params para a view refletir na hora). */
export function invalidateEstoqueCache(): void {
  cache.clear();
}

export async function queryEstoque(force = false): Promise<EstoqueSanguineoRow[]> {
  if (!force) {
    const cached = cache.get(CACHE_KEY);
    if (cached) return cached;
  }
  const pool = getMysqlPool();
  const [rows] = await pool.query<EstoqueSanguineoRow[]>(SQL);
  cache.set(CACHE_KEY, CACHE_OWNER_ID, rows);
  return rows;
}
