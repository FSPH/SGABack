import { db } from "../../../platform/db/prisma.ts";
import { OperatorDirectoryModel } from "../infra/OperatorDirectory.ts";
import { SINGLE_STEP_NAME } from "../domain/analytics/workflowTimings.ts";
import {
  buildTicketTimeline, type DetailedTimelineEvent, type TicketTimelineInput, type TimelineNames,
} from "../domain/analytics/ticketTimeline.ts";
import type { TicketSummaryDTO, TicketTimelineDTO } from "../domain/types.ts";

/**
 * Histórico de senhas com rastreabilidade (admin): carrega eventos/nomes e delega o cálculo ao núcleo puro
 * (analytics/ticketTimeline). Eventos e diretório são best-effort na listagem: falha => senha "legacy" /
 * nome fallback "Operador #id" (o fallback nunca é gravado).
 */

export interface HistoryTicketRow extends TicketTimelineInput {
  workflowId: number | null;
}

interface EventRow {
  id: bigint | number;
  ticketId: number;
  eventType: string;
  occurredAt: Date;
  roomId: number | null;
  operatorId: number | null;
  fromStatus: string | null;
  toStatus: string | null;
  step: number | null;
  reason: string | null;
}

const EVENT_SELECT = {
  id: true, ticketId: true, eventType: true, occurredAt: true, roomId: true, operatorId: true,
  fromStatus: true, toStatus: true, step: true, reason: true,
} as const;

function toEvent(e: EventRow, workflowId: number | null): DetailedTimelineEvent {
  return {
    id: Number(e.id), ticketId: e.ticketId, workflowId, eventType: e.eventType, occurredAt: e.occurredAt,
    operatorId: e.operatorId, step: e.step, roomId: e.roomId, fromStatus: e.fromStatus, toStatus: e.toStatus, reason: e.reason,
  };
}

const operatorIdsOf = (tickets: HistoryTicketRow[], events: EventRow[]) => [
  ...new Set([
    ...events.map((e) => e.operatorId),
    ...tickets.map((t) => t.operatorId),
  ].filter((id): id is number => id !== null)),
];

function namesFor(operators: Map<number, string>, steps: Map<number, string>, rooms: Map<number, string>): TimelineNames {
  return {
    operator: (id) => ({ id, name: operators.get(id) ?? `Operador #${id}` }),
    step: (n) => steps.get(n) ?? `Etapa ${n}`,
    room: (id) => rooms.get(id) ?? null,
  };
}

export class TicketHistoryService {
  /**
   * Resumo por senha da página (1 query de eventos + 1 de nomes, sem N+1). Nunca lança:
   * sem eventos (ou falha ao lê-los) a senha vira "legacy".
   */
  static async summaries(tickets: HistoryTicketRow[]): Promise<Map<number, TicketSummaryDTO>> {
    const out = new Map<number, TicketSummaryDTO>();
    if (tickets.length === 0) return out;

    let events: EventRow[] = [];
    try {
      events = await db().ticketEvent.findMany({
        where: { ticketId: { in: tickets.map((t) => t.id) } },
        select: EVENT_SELECT,
      });
    } catch (e) {
      console.warn(`[TicketHistory] eventos indisponíveis, usando histórico legado: ${e instanceof Error ? e.name : "erro"}`);
    }
    const operators = await OperatorDirectoryModel.findNames(operatorIdsOf(tickets, events));
    const names = namesFor(operators, new Map(), new Map());

    const byTicket = new Map<number, EventRow[]>();
    for (const e of events) {
      const list = byTicket.get(e.ticketId);
      if (list) list.push(e);
      else byTicket.set(e.ticketId, [e]);
    }
    for (const t of tickets) {
      const { summary } = buildTicketTimeline(t, (byTicket.get(t.id) ?? []).map((e) => toEvent(e, t.workflowId)), names);
      out.set(t.id, summary);
    }
    return out;
  }

  /** Linha do tempo completa; null se a senha não existe. */
  static async timeline(ticketId: number): Promise<TicketTimelineDTO | null> {
    const prisma = db();
    const ticket = await prisma.ticket.findUnique({
      where: { id: ticketId },
      select: { id: true, status: true, createdAt: true, calledAt: true, startedAt: true, finishedAt: true, operatorId: true, workflowId: true },
    });
    if (!ticket) return null;

    // Como na listagem: sem ler os eventos a senha vira "legacy" (nunca 500).
    let events: EventRow[] = [];
    try {
      events = await prisma.ticketEvent.findMany({ where: { ticketId }, select: EVENT_SELECT });
    } catch (e) {
      console.warn(`[TicketHistory] eventos indisponíveis na timeline, usando histórico legado: ${e instanceof Error ? e.name : "erro"}`);
    }
    const roomIds = [...new Set(events.map((e) => e.roomId).filter((id): id is number => id !== null))];

    const [operators, steps, rooms] = await Promise.all([
      OperatorDirectoryModel.findNames(operatorIdsOf([ticket], events)),
      loadStepNames(ticket.workflowId),
      loadRoomNames(roomIds),
    ]);
    return buildTicketTimeline(ticket, events.map((e) => toEvent(e, ticket.workflowId)), namesFor(operators, steps, rooms));
  }
}

/** Nome da etapa: fluxo => WorkflowStep.name; etapa única (sem fluxo) => SINGLE_STEP_NAME. Falha => fallback. */
async function loadStepNames(workflowId: number | null): Promise<Map<number, string>> {
  if (workflowId === null) return new Map([[1, SINGLE_STEP_NAME]]);
  const out = new Map<number, string>();
  try {
    const rows = await db().workflowStep.findMany({ where: { workflowId }, select: { stepOrder: true, name: true } });
    for (const r of rows) if (r.name) out.set(r.stepOrder, r.name);
  } catch {
    // degrada para "Etapa N"
  }
  return out;
}

async function loadRoomNames(roomIds: number[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (roomIds.length === 0) return out;
  try {
    const rows = await db().room.findMany({ where: { id: { in: roomIds } }, select: { id: true, name: true } });
    for (const r of rows) out.set(r.id, r.name);
  } catch {
    // degrada: room_name null
  }
  return out;
}
