import { mean } from "./analytics/stats.ts";
import { MAX_PLAUSIBLE_MIN, buildTimeline, stepWaits, walkTimeline, type TimelineEvent } from "./analytics/workflowTimings.ts";

/**
 * Diagrama de um fluxo de atendimento (tela Fluxos > Visualizar): por etapa, espera média/P90, atendimento médio, quem saiu
 * antes do fim (finalizado com motivo) e ausentes; no fluxo todo, quantos entraram, concluíram, saíram, faltaram e seguem
 * em andamento. Puro (sem banco): recebe os eventos do período e a fila ao vivo. Só números, nunca dados de cliente.
 */
export type DiagramEvent = TimelineEvent & { reason?: string | null };

export interface DiagramStepInfo { order: number; name: string; rooms: string[] }
export type LiveCounts = Record<number, { queue: number; serving: number }>;

export interface DiagramStep {
  order: number;
  name: string;
  rooms: string[];
  waitAvgMin: number | null;
  waitP90Min: number | null;
  serviceAvgMin: number | null;
  queue: number;
  serving: number;
  /** Finalizados (cancelados) nesta etapa, com o motivo catalogado quando houver. */
  exited: number;
  exitReasons: Array<{ reason: string; count: number }>;
  /** Senhas que não compareceram ao chamado nesta etapa. */
  absent: number;
  /** Etapa com a maior espera média (só marcada quando o fluxo tem 2+ etapas com dado). */
  bottleneck: boolean;
}

export interface WorkflowDiagram {
  entries: number;
  concluded: number;
  exitedBefore: number;
  absent: number;
  inProgress: number;
  avgTotalMin: number | null;
  steps: DiagramStep[];
}

const minutes = (a: Date, b: Date) => (b.getTime() - a.getTime()) / 60_000;
const round1 = (n: number | null) => (n === null ? null : Math.round(n * 10) / 10);
const NO_REASON = "Sem motivo informado";

export function buildWorkflowDiagram(steps: DiagramStepInfo[], events: DiagramEvent[], live: LiveCounts = {}): WorkflowDiagram {
  const timelines = buildTimeline(events).filter((t) => t.events.some((e) => e.eventType === "created"));
  const lastOrder = steps.reduce((m, s) => Math.max(m, s.order), 0);

  const waits = new Map(stepWaits(timelines).items.map((i) => [i.stepOrder, i]));
  const serviceByStep = new Map<number, number[]>();
  const exitedByStep = new Map<number, Map<string, number>>();
  const absentByStep = new Map<number, Set<number>>();
  const totals: number[] = [];
  let concluded = 0, exitedBefore = 0, absent = 0, inProgress = 0;

  for (const tl of timelines) {
    const created = tl.events.find((e) => e.eventType === "created")!;
    for (const span of walkTimeline(tl.events).spans) {
      if (!span.end || span.start.step === null) continue;
      const min = minutes(span.start.occurredAt, span.end.occurredAt) - span.pausedMs / 60_000;
      if (min >= 0 && min <= MAX_PLAUSIBLE_MIN) serviceByStep.set(span.start.step, [...(serviceByStep.get(span.start.step) ?? []), min]);
    }
    let done: DiagramEvent | undefined;
    let cancelled = false;
    for (const e of tl.events as DiagramEvent[]) {
      if (e.eventType === "finished" && e.step === lastOrder) done = e;
      if (e.eventType === "cancelled" && e.step !== null) {
        cancelled = true;
        const m = exitedByStep.get(e.step) ?? new Map<string, number>();
        const reason = e.reason?.trim() || NO_REASON;
        m.set(reason, (m.get(reason) ?? 0) + 1);
        exitedByStep.set(e.step, m);
      }
      if (e.eventType === "absent" && e.step !== null) absentByStep.set(e.step, (absentByStep.get(e.step) ?? new Set()).add(tl.ticketId));
    }
    const lastType = tl.events[tl.events.length - 1].eventType;
    if (done) {
      concluded++;
      const total = minutes(created.occurredAt, done.occurredAt);
      if (total >= 0 && total <= MAX_PLAUSIBLE_MIN) totals.push(total);
    } else if (cancelled) exitedBefore++;
    else if (lastType === "absent") absent++;
    else inProgress++;
  }

  const out: DiagramStep[] = steps
    .slice()
    .sort((a, b) => a.order - b.order)
    .map((s) => {
      const w = waits.get(s.order);
      const reasons = [...(exitedByStep.get(s.order) ?? new Map<string, number>())].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason, "pt-BR"));
      return {
        order: s.order, name: s.name, rooms: s.rooms,
        waitAvgMin: w?.avg ?? null, waitP90Min: w?.p90 ?? null,
        serviceAvgMin: round1(mean(serviceByStep.get(s.order) ?? [])),
        queue: live[s.order]?.queue ?? 0, serving: live[s.order]?.serving ?? 0,
        exited: reasons.reduce((n, r) => n + r.count, 0), exitReasons: reasons,
        absent: absentByStep.get(s.order)?.size ?? 0,
        bottleneck: false,
      };
    });
  const withWait = out.filter((s) => s.waitAvgMin !== null);
  if (withWait.length > 1) withWait.reduce((a, b) => ((b.waitAvgMin as number) > (a.waitAvgMin as number) ? b : a)).bottleneck = true;

  return { entries: timelines.length, concluded, exitedBefore, absent, inProgress, avgTotalMin: round1(mean(totals)), steps: out };
}
