import { db } from "../lib/prisma.ts";

export type TicketEventType =
  | "created"
  | "called"
  | "recalled"
  | "started"
  | "paused"
  | "resumed"
  | "finished"
  | "absent"
  | "cancelled"
  | "forwarded";

export interface TicketEventInput {
  ticketId: number;
  eventType: TicketEventType;
  roomId?: number | null;
  operatorId?: number | null;
  fromStatus?: string | null;
  toStatus?: string | null;
  step?: number | null;
  /** NUNCA PII: apenas motivo catalogado; é truncado. */
  reason?: string | null;
}

const DEDUPE_WINDOW_MS = 2000;
const MAX_REASON = 120;
const MAX_TRACKED = 5000;

const lastSeen = new Map<string, number>();

function isDuplicate(ticketId: number, eventType: string, now: number): boolean {
  const key = `${ticketId}:${eventType}`;
  const prev = lastSeen.get(key);
  if (prev !== undefined && now - prev < DEDUPE_WINDOW_MS) return true;
  if (lastSeen.size >= MAX_TRACKED) {
    for (const [k, t] of lastSeen) if (now - t >= DEDUPE_WINDOW_MS) lastSeen.delete(k);
    if (lastSeen.size >= MAX_TRACKED) lastSeen.clear();
  }
  lastSeen.set(key, now);
  return false;
}

/** Limpa o estado de deduplicação (uso em testes). */
export function resetTicketEventDedupe() {
  lastSeen.clear();
}

/**
 * Registra eventos de ticket para analytics. Best-effort: chamar DEPOIS do commit do update do ticket;
 * nunca lança (falha só gera warn) para não afetar o fluxo do atendimento.
 */
export class TicketEventRecorder {
  static async record(input: TicketEventInput): Promise<void> {
    try {
      const now = Date.now();
      if (isDuplicate(input.ticketId, input.eventType, now)) return;
      await db().ticketEvent.create({
        data: {
          ticketId: input.ticketId,
          eventType: input.eventType,
          occurredAt: new Date(now),
          roomId: input.roomId ?? null,
          operatorId: input.operatorId ?? null,
          fromStatus: input.fromStatus ?? null,
          toStatus: input.toStatus ?? null,
          step: input.step ?? null,
          reason: input.reason ? input.reason.slice(0, MAX_REASON) : null,
        },
      });
    } catch (e) {
      console.warn(
        `[TicketEventRecorder] falha ao registrar ${input.eventType} do ticket ${input.ticketId}: ${e instanceof Error ? e.name : "erro"}${(e as { code?: string })?.code ? ` (${(e as { code?: string }).code})` : ""}`
      );
    }
  }
}
