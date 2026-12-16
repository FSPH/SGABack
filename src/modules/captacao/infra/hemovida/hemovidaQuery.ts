import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { getHemovidaPool } from "./hemovidaPool.ts";
import type { HemovidaDoacaoRow } from "../../domain/hemovida.ts";
import { TtlCache } from "../../../../platform/cache/TtlCache.ts";

const __dir = dirname(fileURLToPath(import.meta.url));
const SQL = readFileSync(join(__dir, "../../sql/hemovida_doadores.sql"), "utf-8");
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
