import { AnalyticsModel, isMissingEventsTable } from "../infra/AnalyticsModel.ts";
import { AnalyticsService, type Prepared } from "./AnalyticsService.ts";
import {
  buildTimeline, operatorTimings, stepWaits, SINGLE_STEP_NAME, type TimelineEvent,
} from "../domain/analytics/workflowTimings.ts";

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

  /** GET /sla/operators: resposta e atendimento por operador. O filtro operatorId NÃO se aplica (ver model). */
  static async operators(p: Prepared) {
    const l = await load(p);
    const r = operatorTimings(buildTimeline(l.events));
    const names = await AnalyticsModel.fetchOperatorNames(r.items.map((i) => i.operatorId));
    return {
      meta: await meta(p, l),
      operators: r.items.map((i) => ({
        operatorId: i.operatorId,
        name: names.get(i.operatorId) ?? `Operador #${i.operatorId}`,
        response: i.response,
        service: i.service,
      })),
      incompleteTickets: r.incompleteTickets,
      discarded: r.discarded,
    };
  }
}
