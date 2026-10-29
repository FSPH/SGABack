import { mean, median, p90, round, sanitizeDurations, MIN_PERCENTILE_SAMPLE } from "./stats.ts";

/**
 * Durações a partir da linha do tempo (ticket_events): espera por etapa e tempos por operador.
 * Puro (sem hono/prisma/SQL). NÃO usa tickets.called_at/started_at: esses campos são sobrescritos a cada etapa.
 */

/** Teto de plausibilidade de uma duração (24h). Acima disso é tratado como dado corrompido/esquecido (ex.: atendimento nunca encerrado). */
export const MAX_PLAUSIBLE_MIN = 24 * 60;

export const SINGLE_STEP_NAME = "Etapa única";

export type TimelineEventType =
  | "created" | "called" | "recalled" | "started" | "paused" | "resumed" | "finished" | "absent" | "cancelled" | "forwarded";

export interface TimelineEvent {
  id: number;
  ticketId: number;
  /** Fluxo do ticket (null = serviço de etapa única). */
  workflowId: number | null;
  eventType: TimelineEventType | string;
  occurredAt: Date;
  operatorId: number | null;
  step: number | null;
}

export interface TicketTimeline {
  ticketId: number;
  workflowId: number | null;
  /** Ordenados por occurredAt, id. */
  events: TimelineEvent[];
}

export interface Discarded { negative: number; outlier: number }

export interface Stat { count: number; avg: number | null; median: number | null; p90: number | null; lowSample: boolean }

export interface StepStat extends Stat {
  workflowId: number | null;
  stepOrder: number;
  slowest: boolean;
}

export interface OperatorStat {
  operatorId: number;
  response: Stat;
  service: Stat;
}

export interface TimingResult<T> { items: T[]; incompleteTickets: number; discarded: Discarded }

const minutes = (a: Date, b: Date) => (b.getTime() - a.getTime()) / 60_000;

/** Agrupa por ticket e ordena cada linha do tempo por (occurredAt, id). Ordem dos tickets = 1ª aparição. */
export function buildTimeline(events: TimelineEvent[]): TicketTimeline[] {
  const byTicket = new Map<number, TicketTimeline>();
  for (const e of events) {
    const t = byTicket.get(e.ticketId) ?? { ticketId: e.ticketId, workflowId: e.workflowId, events: [] };
    t.events.push(e);
    byTicket.set(e.ticketId, t);
  }
  for (const t of byTicket.values()) {
    t.events.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.id - b.id);
  }
  return [...byTicket.values()];
}

/** Resumo estatístico (amostra baixa: p90 = null, via stats.p90). Valores já saneados. */
export function summarize(values: number[]): Stat {
  return {
    count: values.length,
    avg: round(mean(values), 1),
    median: round(median(values), 1),
    p90: round(p90(values), 1),
    lowSample: values.length < MIN_PERCENTILE_SAMPLE,
  };
}

/** Descarta negativos e outliers (> MAX_PLAUSIBLE_MIN), contando-os em `discarded`. */
function clean(values: number[], discarded: Discarded): number[] {
  const { valid, discardedNegative } = sanitizeDurations(values);
  discarded.negative += discardedNegative;
  const kept = valid.filter((v) => v <= MAX_PLAUSIBLE_MIN);
  discarded.outlier += valid.length - kept.length;
  return kept;
}

const first = (events: TimelineEvent[], pred: (e: TimelineEvent) => boolean) => events.find(pred);

/**
 * Espera por etapa. Entrada: etapa 1 = 'created'; etapa N>1 = 'forwarded' da etapa N-1.
 * Saída: 1ª 'called' da etapa N ('recalled' NÃO conta). Ticket sem 'created', sem chamada em alguma etapa
 * entrada ou com chamada em etapa sem entrada é "incompleto": conta em incompleteTickets e é excluído.
 */
export function stepWaits(timelines: TicketTimeline[]): TimingResult<StepStat> {
  const discarded: Discarded = { negative: 0, outlier: 0 };
  const samples = new Map<string, { workflowId: number | null; stepOrder: number; values: number[] }>();
  let incompleteTickets = 0;

  for (const tl of timelines) {
    const created = first(tl.events, (e) => e.eventType === "created");
    if (!created) { incompleteTickets++; continue; }

    const waits: Array<{ step: number; min: number }> = [];
    let complete = true;
    const steps = new Set<number>([1]);
    for (const e of tl.events) {
      if (e.eventType === "forwarded") {
        if (e.step === null) { complete = false; break; }
        steps.add(e.step + 1);
      } else if (e.eventType === "called") {
        if (e.step === null) { complete = false; break; }
        steps.add(e.step);
      }
    }
    if (complete) {
      for (const step of [...steps].sort((a, b) => a - b)) {
        const entry = step === 1
          ? created
          : first(tl.events, (e) => e.eventType === "forwarded" && e.step === step - 1);
        const exit = first(tl.events, (e) => e.eventType === "called" && e.step === step);
        if (!entry || !exit) { complete = false; break; }
        waits.push({ step, min: minutes(entry.occurredAt, exit.occurredAt) });
      }
    }
    if (!complete) { incompleteTickets++; continue; }

    for (const w of waits) {
      const [v] = clean([w.min], discarded);
      if (v === undefined) continue;
      const key = `${tl.workflowId ?? "-"}:${w.step}`;
      const g = samples.get(key) ?? { workflowId: tl.workflowId, stepOrder: w.step, values: [] };
      g.values.push(v);
      samples.set(key, g);
    }
  }

  const items: StepStat[] = [...samples.values()]
    .map((g) => ({ workflowId: g.workflowId, stepOrder: g.stepOrder, ...summarize(g.values), slowest: false }))
    .sort((a, b) => (a.workflowId ?? -1) - (b.workflowId ?? -1) || a.stepOrder - b.stepOrder);

  // "Mais lenta": maior média entre as etapas (só faz sentido comparar com 2 ou mais).
  if (items.length > 1) {
    let slow = items[0];
    for (const it of items) if ((it.avg ?? -1) > (slow.avg ?? -1)) slow = it;
    slow.slowest = true;
  }
  return { items, incompleteTickets, discarded };
}

/**
 * Tempos por operador, atribuídos ao operador do evento 'started':
 *  - resposta = 'called' (mais recente antes do início) -> 'started';
 *  - atendimento = 'started' -> 'finished' | 'forwarded', menos os intervalos 'paused' -> 'resumed'
 *    (pausa sem retomada até o fim também é descontada).
 * Anomalias (started sem encerramento, encerramento sem started, started sem called ou sem operador)
 * tornam o ticket incompleto: conta em incompleteTickets e é excluído. Chamada sem início por
 * ausência/cancelamento não é anomalia (simplesmente não gera amostra).
 */
export function operatorTimings(timelines: TicketTimeline[]): TimingResult<OperatorStat> {
  const discarded: Discarded = { negative: 0, outlier: 0 };
  const acc = new Map<number, { response: number[]; service: number[] }>();
  let incompleteTickets = 0;

  for (const tl of timelines) {
    const out: Array<{ operatorId: number; kind: "response" | "service"; min: number }> = [];
    let complete = true;
    let lastCalled: Date | null = null;
    let open: { operatorId: number; at: Date; pausedMs: number; pausedSince: Date | null } | null = null;

    for (const e of tl.events) {
      switch (e.eventType) {
        case "called":
          lastCalled = e.occurredAt;
          break;
        case "started":
          if (open || e.operatorId === null || !lastCalled) { complete = false; break; }
          out.push({ operatorId: e.operatorId, kind: "response", min: minutes(lastCalled, e.occurredAt) });
          open = { operatorId: e.operatorId, at: e.occurredAt, pausedMs: 0, pausedSince: null };
          lastCalled = null;
          break;
        case "paused":
          if (open && !open.pausedSince) open.pausedSince = e.occurredAt;
          break;
        case "resumed":
          if (open?.pausedSince) {
            open.pausedMs += e.occurredAt.getTime() - open.pausedSince.getTime();
            open.pausedSince = null;
          }
          break;
        case "finished":
        case "forwarded": {
          if (!open) { complete = false; break; }
          const pausedMs = open.pausedMs + (open.pausedSince ? e.occurredAt.getTime() - open.pausedSince.getTime() : 0);
          out.push({ operatorId: open.operatorId, kind: "service", min: minutes(open.at, e.occurredAt) - pausedMs / 60_000 });
          open = null;
          break;
        }
        default:
          break; // recalled/created/absent/cancelled não alteram os intervalos
      }
      if (!complete) break;
    }
    if (open) complete = false; // atendimento iniciado e nunca encerrado
    if (!complete) { incompleteTickets++; continue; }

    for (const s of out) {
      const [v] = clean([s.min], discarded);
      if (v === undefined) continue;
      const g = acc.get(s.operatorId) ?? { response: [], service: [] };
      g[s.kind].push(v);
      acc.set(s.operatorId, g);
    }
  }

  const items: OperatorStat[] = [...acc.entries()]
    .map(([operatorId, g]) => ({ operatorId, response: summarize(g.response), service: summarize(g.service) }))
    .sort((a, b) => (b.service.avg ?? -1) - (a.service.avg ?? -1) || a.operatorId - b.operatorId);
  return { items, incompleteTickets, discarded };
}
