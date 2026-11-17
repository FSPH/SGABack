import { MAX_PLAUSIBLE_MIN, stepEnteredBy, walkTimeline, pausedMsUntil, type ServiceSpan, type TimelineEvent } from "./workflowTimings.ts";
import { round } from "./stats.ts";
import type {
  OperatorRef, StepSegmentDTO, TicketSummaryDTO, TicketTimelineDTO, TimelineEventDTO,
} from "../shared/types.ts";

/**
 * Linha do tempo de UMA senha (histórico com rastreabilidade): resumo, tempo por etapa e eventos.
 * Puro (sem hono/prisma). NÃO usa tickets.called_at/started_at/finished_at/operator_id quando há eventos
 * (são sobrescritos a cada etapa); só no modo "legacy" (senha sem nenhum evento), de forma aproximada.
 */

/** Evento com os campos de exibição (além dos usados pelas durações). */
export interface DetailedTimelineEvent extends TimelineEvent {
  roomId: number | null;
  fromStatus: string | null;
  toStatus: string | null;
  reason: string | null;
}

/** Campos da senha necessários (apenas para o modo legado e o tempo total). */
export interface TicketTimelineInput {
  id: number;
  /** Status atual (só o modo legado usa, para saber se há "quem finalizou"). */
  status?: string | null;
  createdAt: Date;
  calledAt: Date | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  operatorId: number | null;
}

/** Resolução de nomes injetada (mantém o núcleo puro). */
export interface TimelineNames {
  operator: (id: number) => OperatorRef;
  step: (step: number) => string;
  room: (id: number) => string | null;
}

const TERMINAL = new Set(["finished", "absent", "cancelled", "lost"]);
/** Status de ticket encerrados por um operador (perdida é automática e fica de fora). */
const FINISHED_BY_OPERATOR = new Set(["finished", "unfit", "absent", "cancelled"]);
const MS_MIN = 60_000;

/** Duração em minutos (2 casas); ausente ou negativa => null. */
function dur(from: Date | null | undefined, to: Date | null | undefined): number | null {
  if (!from || !to) return null;
  return minutesOrNull((to.getTime() - from.getTime()) / MS_MIN);
}

function minutesOrNull(min: number): number | null {
  return min < 0 ? null : round(min, 2);
}

const sum = (values: Array<number | null>): number | null => {
  const v = values.filter((x): x is number => x !== null);
  return v.length === 0 ? null : round(v.reduce((a, b) => a + b, 0), 2);
};

const stepOf = (e: TimelineEvent) => e.step ?? 1;

function sortEvents(events: DetailedTimelineEvent[]): DetailedTimelineEvent[] {
  return [...events].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.id - b.id);
}

/** Evento terminal em vigor: o último terminal, desde que nada tenha reaberto a senha depois dele. */
function terminalEvent(events: DetailedTimelineEvent[]): DetailedTimelineEvent | null {
  let idx = -1;
  events.forEach((e, i) => { if (TERMINAL.has(e.eventType)) idx = i; });
  if (idx < 0) return null;
  const reopened = events.slice(idx + 1).some((e) => e.eventType === "called" || e.eventType === "started");
  return reopened ? null : events[idx];
}

function legacy(ticket: TicketTimelineInput, names: TimelineNames): TicketTimelineDTO {
  const ref = ticket.operatorId === null ? null : names.operator(ticket.operatorId);
  return {
    ticket_id: ticket.id,
    summary: {
      source: "legacy",
      started_by: ref,
      // operator_id é o último operador; só é "quem finalizou" se a senha de fato foi encerrada por operador
      // (perdida/em aberto => null).
      finished_by: ticket.status != null && FINISHED_BY_OPERATOR.has(ticket.status) ? ref : null,
      total_wait_min: dur(ticket.createdAt, ticket.calledAt),
      total_service_min: dur(ticket.startedAt, ticket.finishedAt),
      total_paused_min: null,
      total_elapsed_min: dur(ticket.createdAt, ticket.finishedAt),
      recalls: 0,
      transfers: 0,
      steps: 0,
      incomplete: false,
    },
    steps: [],
    events: [],
  };
}

function buildSegment(
  step: number,
  events: DetailedTimelineEvent[],
  spans: ServiceSpan<DetailedTimelineEvent>[],
  terminal: DetailedTimelineEvent | null,
  names: TimelineNames,
): { segment: StepSegmentDTO; missingEntry: boolean } {
  const inStep = events.filter((e) => stepOf(e) === step);
  const entry = step === 1
    ? events.find((e) => e.eventType === "created")
    : events.find((e) => stepEnteredBy({ eventType: e.eventType, step: stepOf(e) }) === step);
  const called = inStep.find((e) => e.eventType === "called");
  const stepSpans = spans.filter((s) => stepOf(s.start) === step);
  const first = stepSpans[0];
  const last = stepSpans[stepSpans.length - 1];
  const stepTerminal = terminal && stepOf(terminal) === step ? terminal : null;

  // Fim da etapa: encerramento do último atendimento, ou o evento terminal ocorrido nela.
  const endEvent = last?.end ?? stepTerminal;
  const endedAt = endEvent?.occurredAt ?? null;

  let gross: number | null = null;
  let paused: number | null = null;
  if (stepSpans.length > 0) {
    const parts = stepSpans.map((s) => {
      const end = s.end?.occurredAt ?? (stepTerminal ? stepTerminal.occurredAt : null);
      return {
        gross: dur(s.start.occurredAt, end),
        paused: end ? pausedMsUntil(s, end) / MS_MIN : s.pausedMs / MS_MIN,
      };
    });
    gross = sum(parts.map((p) => p.gross));
    paused = round(parts.reduce((a, p) => a + p.paused, 0), 2);
  }
  const net = gross === null || paused === null ? null : minutesOrNull(gross - paused);

  const waitMin = dur(entry?.occurredAt, called?.occurredAt);
  const responseMin = first ? dur(first.calledAt, first.start.occurredAt) : null;
  const anomalous = [waitMin, responseMin, gross, net].some((v) => v !== null && v > MAX_PLAUSIBLE_MIN);
  const room = first?.start.roomId ?? called?.roomId ?? null;

  const endOperatorId = endEvent && endEvent.eventType !== "lost" ? endEvent.operatorId : null;
  return {
    missingEntry: !entry,
    segment: {
      step,
      step_name: names.step(step),
      entered_at: entry?.occurredAt.toISOString() ?? null,
      called_at: called?.occurredAt.toISOString() ?? null,
      started_at: first?.start.occurredAt.toISOString() ?? null,
      ended_at: endedAt?.toISOString() ?? null,
      start_operator: first?.start.operatorId != null ? names.operator(first.start.operatorId) : null,
      end_operator: endOperatorId !== null ? names.operator(endOperatorId) : null,
      room_name: room !== null ? names.room(room) : null,
      wait_min: waitMin,
      response_min: responseMin,
      paused_min: paused,
      gross_service_min: gross,
      net_service_min: net,
      recalls: inStep.filter((e) => e.eventType === "recalled").length,
      anomalous,
    },
  };
}

/**
 * Monta resumo + etapas + eventos. Sem eventos => "legacy". Tolera dados faltando/duplicados
 * (marca `incomplete`, nunca lança). Em andamento: `ended_at` null e nada é calculado até "agora".
 */
export function buildTicketTimeline(
  ticket: TicketTimelineInput,
  rawEvents: DetailedTimelineEvent[],
  names: TimelineNames,
): TicketTimelineDTO {
  if (rawEvents.length === 0) return legacy(ticket, names);

  const events = sortEvents(rawEvents);
  const walk = walkTimeline(events);
  const terminal = terminalEvent(events);

  const stepNumbers = new Set<number>([1]);
  for (const e of events) {
    stepNumbers.add(stepOf(e));
    const entered = stepEnteredBy({ eventType: e.eventType, step: stepOf(e) });
    if (entered !== null && entered >= 1) stepNumbers.add(entered);
  }
  let incomplete = walk.anomalous;
  const steps: StepSegmentDTO[] = [];
  for (const n of [...stepNumbers].sort((a, b) => a - b)) {
    const { segment, missingEntry } = buildSegment(n, events, walk.spans, terminal, names);
    if (missingEntry) incomplete = true;
    steps.push(segment);
  }

  const firstStart = walk.spans[0]?.start.operatorId ?? null;
  const finishedBy = terminal && terminal.eventType !== "lost" && terminal.operatorId !== null
    ? names.operator(terminal.operatorId)
    : null;

  const timelineEvents: TimelineEventDTO[] = events.map((e, i) => ({
    id: e.id,
    event_type: e.eventType,
    occurred_at: e.occurredAt.toISOString(),
    step: e.step,
    step_name: e.step === null ? null : names.step(e.step),
    room_id: e.roomId,
    room_name: e.roomId === null ? null : names.room(e.roomId),
    operator: e.operatorId === null ? null : names.operator(e.operatorId),
    from_status: e.fromStatus,
    to_status: e.toStatus,
    reason: e.reason,
    elapsed_since_prev_min: i === 0 ? null : dur(events[i - 1].occurredAt, e.occurredAt),
  }));

  const summary: TicketSummaryDTO = {
    source: "events",
    started_by: firstStart === null ? null : names.operator(firstStart),
    finished_by: finishedBy,
    total_wait_min: sum(steps.map((s) => s.wait_min)),
    total_service_min: sum(steps.map((s) => s.net_service_min)),
    total_paused_min: sum(steps.map((s) => s.paused_min)),
    total_elapsed_min: terminal ? dur(ticket.createdAt, terminal.occurredAt) : null,
    recalls: events.filter((e) => e.eventType === "recalled").length,
    transfers: events.filter((e) => e.eventType === "forwarded").length,
    steps: steps.length,
    incomplete,
  };
  return { ticket_id: ticket.id, summary, steps, events: timelineEvents };
}
