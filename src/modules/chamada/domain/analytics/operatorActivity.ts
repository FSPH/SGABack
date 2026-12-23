import { completedSpans, isPlausibleMinutes, type TicketTimeline } from "./workflowTimings.ts";

/** Sala sentinela para atendimentos cujo evento não registrou a sala (eventos antigos). */
export const UNREGISTERED_ROOM_ID = 0;

/** Atividade de um operador no período, contada a partir dos eventos (atribuída pelo evento, não pelo último operador do ticket). */
export interface OperatorActivity {
  operatorId: number;
  /** Chamadas feitas (evento "called"; rechamadas não entram). */
  calls: number;
  absent: number;
  cancelled: number;
  /**
   * Atendimentos concluídos com tempo válido, por serviço e por sala: mesma base do total do operador
   * (operatorTimings.service.count). Sala não registrada no evento vai para UNREGISTERED_ROOM_ID.
   */
  byService: Map<number, number>;
  byRoom: Map<number, number>;
  pauses: number;
  /** Tempo total em pausa (pausa -> retomada do mesmo operador); pausas sem retomada ficam fora. */
  pausedMinutes: number;
}

const blank = (operatorId: number): OperatorActivity => ({
  operatorId, calls: 0, absent: 0, cancelled: 0, byService: new Map(), byRoom: new Map(), pauses: 0, pausedMinutes: 0,
});

const bump = (m: Map<number, number>, key: number | null | undefined) => {
  if (key === null || key === undefined) return;
  m.set(key, (m.get(key) ?? 0) + 1);
};

/** Puro: sem banco. Recebe as linhas do tempo já agrupadas por ticket (buildTimeline). */
export function operatorActivity(timelines: TicketTimeline[]): OperatorActivity[] {
  const by = new Map<number, OperatorActivity>();
  const of = (id: number) => by.get(id) ?? (by.set(id, blank(id)), by.get(id)!);

  for (const t of timelines) {
    // pausa aberta por operador neste ticket
    const openPause = new Map<number, Date>();
    for (const e of t.events) {
      if (e.operatorId === null) continue;
      const a = of(e.operatorId);
      switch (e.eventType) {
        case "called": a.calls++; break;
        case "absent": a.absent++; break;
        case "cancelled": a.cancelled++; break;
        case "paused":
          a.pauses++;
          openPause.set(e.operatorId, e.occurredAt);
          break;
        case "resumed": {
          const since = openPause.get(e.operatorId);
          if (since) {
            const min = (e.occurredAt.getTime() - since.getTime()) / 60_000;
            if (isPlausibleMinutes(min)) a.pausedMinutes += min;
            openPause.delete(e.operatorId);
          }
          break;
        }
        default: break;
      }
    }
  }

  // Distribuição por serviço/sala sobre os mesmos atendimentos que compõem o total (service.count).
  for (const s of completedSpans(timelines).spans) {
    if (!isPlausibleMinutes(s.serviceMin)) continue;
    const a = of(s.operatorId);
    bump(a.byService, s.start.serviceId);
    bump(a.byRoom, s.start.roomId ?? UNREGISTERED_ROOM_ID);
  }
  return [...by.values()];
}
