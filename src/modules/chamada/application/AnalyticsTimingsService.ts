import { AnalyticsModel, isMissingEventsTable } from "../infra/AnalyticsModel.ts";
import { AnalyticsService, type Prepared } from "./AnalyticsService.ts";
import {
  buildTimeline, operatorTimings, stepWaits, SINGLE_STEP_NAME, type TimelineEvent,
} from "../domain/analytics/workflowTimings.ts";
import { operatorActivity, UNREGISTERED_ROOM_ID } from "../domain/analytics/operatorActivity.ts";

export const UNREGISTERED_ROOM_NAME = "Sala não registrada";

/**
 * Tempos por etapa e por operador (aba Estatísticas > SLA), calculados a partir de ticket_events.
 * Só entram tickets que têm eventos; sem backfill. Mesmos filtros/coorte do /sla.
 */

interface Loaded { events: TimelineEvent[]; truncated: boolean; eventsAvailable: boolean }

async function load(p: Prepared): Promise<Loaded> {
  try {
    const r = await AnalyticsModel.fetchTimelineEvents(p.filters, p.filters);
    return { ...r, eventsAvailable: true };
  } catch (e) {
    if (!isMissingEventsTable(e)) throw e;
    return { events: [], truncated: false, eventsAvailable: false };
  }
}

const meta = (p: Prepared, l: Loaded, extra: Record<string, unknown> = {}) =>
  AnalyticsService.meta(p, { rows: [], truncated: l.truncated, eventsAvailable: l.eventsAvailable }, extra);

export class AnalyticsTimingsService {
  /** GET /sla/steps: espera por etapa do fluxo (entrada -> 1ª chamada da etapa). */
  static async steps(p: Prepared) {
    const l = await load(p);
    const r = stepWaits(buildTimeline(l.events));
    const workflowIds = [...new Set(r.items.map((i) => i.workflowId).filter((id): id is number => id !== null))];
    const names = await AnalyticsModel.fetchStepNames(workflowIds);
    return {
      meta: await meta(p, l),
      steps: r.items.map((i) => ({
        workflowId: i.workflowId,
        workflowName: i.workflowId === null ? SINGLE_STEP_NAME : names.workflows.get(i.workflowId) ?? `Fluxo #${i.workflowId}`,
        stepOrder: i.stepOrder,
        stepName: i.workflowId === null ? SINGLE_STEP_NAME : names.steps.get(`${i.workflowId}:${i.stepOrder}`) ?? `Etapa ${i.stepOrder}`,
        samples: i.count,
        avg: i.avg,
        median: i.median,
        p90: i.p90,
        lowSample: i.lowSample,
        slowest: i.slowest,
      })),
      incompleteTickets: r.incompleteTickets,
      discarded: r.discarded,
    };
  }

  /** GET /sla/operators: tempos e atividade por operador. O filtro operatorId NÃO se aplica (ver model). */
  static async operators(p: Prepared) {
    const l = await load(p);
    const timelines = buildTimeline(l.events);
    const r = operatorTimings(timelines);
    const activity = new Map(operatorActivity(timelines).map((a) => [a.operatorId, a]));
    const timings = new Map(r.items.map((i) => [i.operatorId, i]));
    // O ranking continua só com quem tem tempos válidos; a atividade (chamadas, ausências, salas, pausas) enriquece cada linha.
    const ids = [...timings.keys()];
    const serviceIds = [...new Set(ids.flatMap((id) => [...(activity.get(id)?.byService.keys() ?? [])]))];
    const roomIds = [...new Set(ids.flatMap((id) => [...(activity.get(id)?.byRoom.keys() ?? [])]))]
      .filter((id) => id !== UNREGISTERED_ROOM_ID);
    const [names, catalog] = await Promise.all([
      AnalyticsModel.fetchOperatorNames(ids),
      AnalyticsModel.fetchServiceAndRoomNames(serviceIds, roomIds),
    ]);
    const counted = (m: Map<number, number>, label: (id: number) => string) =>
      [...m.entries()].sort((x, y) => y[1] - x[1]).map(([id, count]) => ({ id, name: label(id), count }));
    const serviceLabel = (id: number) => catalog.services.get(id) ?? `Serviço #${id}`;
    // Sala 0 = evento sem sala registrada; "Sala #id" só para sala que existia e foi removida.
    const roomLabel = (id: number) =>
      id === UNREGISTERED_ROOM_ID ? UNREGISTERED_ROOM_NAME : catalog.rooms.get(id) ?? `Sala #${id}`;
    return {
      meta: await meta(p, l),
      operators: ids.map((id) => {
        const t = timings.get(id);
        const a = activity.get(id);
        return {
          operatorId: id,
          name: names.get(id) ?? `Operador #${id}`,
          response: t!.response,
          service: t!.service,
          calls: a?.calls ?? 0,
          absent: a?.absent ?? 0,
          cancelled: a?.cancelled ?? 0,
          pauses: a?.pauses ?? 0,
          pausedMinutes: Math.round(a?.pausedMinutes ?? 0),
          byService: a ? counted(a.byService, serviceLabel) : [],
          byRoom: a ? counted(a.byRoom, roomLabel) : [],
        };
      }),
      incompleteTickets: r.incompleteTickets,
      discarded: r.discarded,
    };
  }
}
