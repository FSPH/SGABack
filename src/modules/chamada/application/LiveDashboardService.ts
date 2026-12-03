import { LiveDashboardModel } from "../infra/LiveDashboardModel.ts";
import { AnalyticsTargetsService } from "./AnalyticsTargetsService.ts";
import { buildLiveDashboard, type LiveDashboard } from "../domain/liveDashboard.ts";
import { getBusinessDayStart } from "../domain/dateUtils.ts";

/** Foto válida por poucos segundos: o custo no banco independe de quantas telas/abas fazem polling. */
export const LIVE_CACHE_TTL_MS = 5_000;
const MAX_CACHE_KEYS = 100;

const cache = new Map<string, { at: number; value: Promise<LiveDashboard> }>();

/** Limpa o cache (uso em testes). */
export function clearLiveCache() {
  cache.clear();
}

async function compute(unitId?: number): Promise<LiveDashboard> {
  const dayStart = getBusinessDayStart();
  const [tickets, services, rooms, targets] = await Promise.all([
    LiveDashboardModel.tickets(dayStart, unitId),
    LiveDashboardModel.services(unitId),
    LiveDashboardModel.rooms(unitId),
    AnalyticsTargetsService.load(),
  ]);
  return buildLiveDashboard({ now: new Date(), dayStart, tickets, services, rooms, targets });
}

export class LiveDashboardService {
  /** Foto do dia em curso para a unidade (ou todas, sem `unitId`). Requisições simultâneas compartilham a mesma consulta. */
  static get(unitId?: number): Promise<LiveDashboard> {
    const key = String(unitId ?? "all");
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < LIVE_CACHE_TTL_MS) return hit.value;
    if (cache.size >= MAX_CACHE_KEYS) cache.delete(cache.keys().next().value as string);
    const value = compute(unitId);
    cache.set(key, { at: Date.now(), value });
    // Falha não fica em cache: a próxima chamada tenta de novo.
    value.catch(() => {
      if (cache.get(key)?.value === value) cache.delete(key);
    });
    return value;
  }
}
