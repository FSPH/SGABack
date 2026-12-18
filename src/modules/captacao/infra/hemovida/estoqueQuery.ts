import { TtlCache } from "../../../../platform/cache/TtlCache.ts";
import type { EstoqueSanguineoRow } from "../../domain/estoque.ts";
import { computeSituacao, normalizarRh } from "../../domain/estoque.ts";
import { queryVwestoque } from "./hemovidaEstoqueQuery.ts";
import { queryParamsPg } from "./HemovidaEstoqueParamRepository.ts";

const CACHE_MS = 5 * 60_000;
const cache = new TtlCache<EstoqueSanguineoRow[]>(CACHE_MS);
/** As bolsas (vwestoque) são as mesmas para todos; as faixas são por empresa => uma entrada por empresa (dona = a empresa). */
const cacheKey = (empresaOperadoraId: number) => `estoque_sanguineo:${empresaOperadoraId}`;

/** Invalida o cache do estoque da empresa (após salvar os parâmetros, para refletir na hora); sem empresa, de todas. */
export function invalidateEstoqueCache(empresaOperadoraId?: number): void {
  if (empresaOperadoraId === undefined) cache.clear();
  else cache.deleteOwner(empresaOperadoraId);
}

/** Estoque por tipo com a situação calculada pelas faixas DA EMPRESA (hemovida_estoque_param). */
export async function queryEstoque(empresaOperadoraId: number, force = false): Promise<EstoqueSanguineoRow[]> {
  const key = cacheKey(empresaOperadoraId);
  if (!force) {
    const cached = cache.get(key);
    if (cached) return cached;
  }

  const [bolsas, params] = await Promise.all([queryVwestoque(), queryParamsPg(empresaOperadoraId)]);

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

  cache.set(key, empresaOperadoraId, rows);
  return rows;
}
