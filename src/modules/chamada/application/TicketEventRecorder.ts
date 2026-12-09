import { db } from "../../../platform/db/prisma.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";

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
  | "forwarded"
  | "lost"
  | "admin_skipped"
  | "admin_reverted";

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

function toRow(input: TicketEventInput, occurredAt: Date) {
  return {
    empresaOperadoraId: currentEmpresaId(),
    ticketId: input.ticketId,
    eventType: input.eventType,
    occurredAt,
    roomId: input.roomId ?? null,
    operatorId: input.operatorId ?? null,
    fromStatus: input.fromStatus ?? null,
    toStatus: input.toStatus ?? null,
    step: input.step ?? null,
    reason: input.reason ? input.reason.slice(0, MAX_REASON) : null,
  };
}

function warnFailure(what: string, e: unknown) {
  console.warn(
    `[TicketEventRecorder] falha ao registrar ${what}: ${e instanceof Error ? e.name : "erro"}${(e as { code?: string })?.code ? ` (${(e as { code?: string }).code})` : ""}`
  );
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
      await db().ticketEvent.create({ data: toRow(input, new Date(now)) });
    } catch (e) {
      warnFailure(`${input.eventType} do ticket ${input.ticketId}`, e);
    }
  }

  /** Mesmo contrato de `record` (dedupe + best-effort), em lote: 1 INSERT para N eventos. */
  static async recordMany(inputs: TicketEventInput[]): Promise<void> {
    if (inputs.length === 0) return;
    try {
      const now = Date.now();
      const at = new Date(now);
      const data = inputs.filter((i) => !isDuplicate(i.ticketId, i.eventType, now)).map((i) => toRow(i, at));
      if (data.length === 0) return;
      await db().ticketEvent.createMany({ data });
    } catch (e) {
      warnFailure(`${inputs[0].eventType} em lote (${inputs.length} tickets)`, e);
    }
  }
}
