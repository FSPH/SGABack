import { LiveDashboardModel } from "../infra/LiveDashboardModel.ts";
import { AnalyticsTargetsService } from "./AnalyticsTargetsService.ts";
import { buildLiveDashboard, type LiveDashboard } from "../domain/liveDashboard.ts";
import { getBusinessDayStart } from "../domain/dateUtils.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";

/** Foto válida por poucos segundos: o custo no banco independe de quantas telas/abas fazem polling. */
export const LIVE_CACHE_TTL_MS = 5_000;
const MAX_CACHE_KEYS = 100;

const cache = new Map<string, { at: number; value: Promise<LiveDashboard> }>();

/** Limpa o cache (uso em testes). */
export function clearLiveCache() {
  cache.clear();
}

async function compute(unitId?: number, serviceId?: number): Promise<LiveDashboard> {
  const dayStart = getBusinessDayStart();
  const [tickets, allServices, allRooms, targets] = await Promise.all([
    LiveDashboardModel.tickets(dayStart, unitId, serviceId),
    LiveDashboardModel.services(unitId),
    LiveDashboardModel.rooms(unitId),
    AnalyticsTargetsService.load(),
  ]);
  // Filtro por serviço: só a etapa escolhida e as salas que a atendem.
  const services = serviceId ? allServices.filter((s) => s.id === serviceId) : allServices;
  const rooms = serviceId ? allRooms.filter((r) => r.serviceIds.includes(serviceId)) : allRooms;
  return buildLiveDashboard({ now: new Date(), dayStart, tickets, services, rooms, targets });
}

export class LiveDashboardService {
  /**
   * Foto do dia em curso para a unidade (ou todas, sem `unitId`) e, opcionalmente, para um serviço. Requisições simultâneas compartilham a mesma consulta.
   * A chave inclui a EMPRESA: uma foto nunca é servida a outra empresa.
   */
  static get(unitId?: number, serviceId?: number): Promise<LiveDashboard> {
    const key = `${currentEmpresaId()}:${unitId ?? "all"}:${serviceId ?? "all"}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < LIVE_CACHE_TTL_MS) return hit.value;
    if (cache.size >= MAX_CACHE_KEYS) cache.delete(cache.keys().next().value as string);
    const value = compute(unitId, serviceId);
    cache.set(key, { at: Date.now(), value });
    // Falha não fica em cache: a próxima chamada tenta de novo.
    value.catch(() => {
      if (cache.get(key)?.value === value) cache.delete(key);
    });
    return value;
  }
}
