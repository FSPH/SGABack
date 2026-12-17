import { TtlCache } from "../../../../platform/cache/TtlCache.ts";
import type { EstoqueSanguineoRow } from "../../domain/estoque.ts";
import { computeSituacao, normalizarRh } from "../../domain/estoque.ts";
import { queryVwestoque } from "../hemovida/hemovidaEstoqueQuery.ts";
import { queryParams } from "./estoqueParamsQuery.ts";

const CACHE_MS = 5 * 60_000;
const cache = new TtlCache<EstoqueSanguineoRow[]>(CACHE_MS);
const CACHE_KEY = "estoque_sanguineo";
const CACHE_OWNER_ID = 0;

/** Invalida o cache do estoque (chamar após salvar tb_interface_params para refletir na hora). */
export function invalidateEstoqueCache(): void {
  cache.clear();
}

export async function queryEstoque(force = false): Promise<EstoqueSanguineoRow[]> {
  if (!force) {
    const cached = cache.get(CACHE_KEY);
    if (cached) return cached;
  }

  const [bolsas, params] = await Promise.all([queryVwestoque(), queryParams()]);

  const paramsMap = new Map(params.map((p) => [`${p.grupoabo.trim()}${normalizarRh(p.fatorrh)}`, p]));

  const toRow = (grupo: string, rhRaw: string, qty: number, updated: Date | null): EstoqueSanguineoRow => {
    const param = paramsMap.get(`${grupo}${normalizarRh(rhRaw)}`);
    return {
      grupoabo: grupo,
      fatorrh: rhRaw,
      estoque: qty,
      minimo: param?.estoque_min ?? null,
      ideal: param?.estoque_ideal ?? null,
      situacao: param ? computeSituacao(qty, param) : "DESCONHECIDA",
      updated,
      alerta_max: param?.estoque_alerta_max ?? null,
      alerta_min: param?.estoque_alerta_min ?? null,
      critico_max: param?.estoque_critico_max ?? null,
      critoco_min: param?.estoque_critico_min ?? null,
      emergencia: param?.estoque_emergencia ?? null,
      cobertura: null,
    };
  };

  const bolsasMap = new Map(bolsas.map((b) => [`${b.grupoabo.trim()}${normalizarRh(b.fatorrh)}`, b]));

  // Tipos com bolsas
  const rows: EstoqueSanguineoRow[] = bolsas.map((b) => toRow(b.grupoabo.trim(), b.fatorrh, b.bolsas, b.updated));

  // Tipos sem bolsas: aparecem com 0 (emergência) para alertar o operador
  for (const p of params) {
    const key = `${p.grupoabo.trim()}${normalizarRh(p.fatorrh)}`;
    if (!bolsasMap.has(key)) rows.push(toRow(p.grupoabo.trim(), p.fatorrh, 0, null));
  }

  cache.set(CACHE_KEY, CACHE_OWNER_ID, rows);
  return rows;
}
