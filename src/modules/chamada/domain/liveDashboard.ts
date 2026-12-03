import { resolveTarget, type TargetConfig } from "./analytics/sla.ts";

/**
 * Painel ao vivo (tela inicial): regras puras, sem banco. Nunca carrega PII do cliente
 * (sem customerName/notas); só número da senha e nome de operador (equipe).
 */

export interface LiveTicket {
  id: number;
  ticketNumber: string;
  serviceId: number;
  unitId: number;
  isPriority: boolean;
  status: string;
  roomId: number | null;
  createdAt: Date;
  calledAt: Date | null;
  pausedAt: Date | null;
  updatedAt: Date;
}

export interface LiveService {
  id: number;
  name: string;
  slaMinutes: number | null;
}

export interface LiveRoom {
  id: number;
  name: string;
  serviceIds: number[];
  /** Operador presente na sala (ocupação ativa); null = sala sem operador. */
  operatorName: string | null;
  hasOperator: boolean;
}

export interface LiveInput {
  now: Date;
  dayStart: Date;
  tickets: LiveTicket[];
  services: LiveService[];
  rooms: LiveRoom[];
  targets: TargetConfig;
}

export type Level = "ok" | "perto" | "acima";
export type RoomState = "at" | "livre" | "pausa" | "fech";
export type AlertKind = "crit" | "aviso" | "info";

const WAITING = "waiting";
const ACTIVE = ["called", "in_service", "paused"];
const CLOSED_OTHER = ["absent", "cancelled", "perdida", "perdido", "unfit"];
/** A partir de 80% da meta a espera já é "perto". */
const NEAR_RATIO = 0.8;
const HOUR_MS = 3_600_000;

const minutes = (from: Date, to: Date) => Math.max(0, (to.getTime() - from.getTime()) / 60_000);
const round = (n: number) => Math.round(n);
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

export function levelFor(waitMin: number, target: number | null): Level {
  if (target === null) return "ok";
  if (waitMin > target) return "acima";
  return waitMin >= target * NEAR_RATIO ? "perto" : "ok";
}

export function buildLiveDashboard(input: LiveInput) {
  const { now, dayStart, targets } = input;
  const services = new Map(input.services.map((s) => [s.id, s]));
  const tickets = input.tickets.filter((t) => t.createdAt >= dayStart);

  const targetOf = (t: LiveTicket) =>
    resolveTarget(targets, {
      serviceId: t.serviceId,
      unitId: t.unitId,
      isPriority: t.isPriority,
      serviceSlaMinutes: services.get(t.serviceId)?.slaMinutes ?? null,
    });

  const waiting = tickets.filter((t) => t.status === WAITING);
  const active = tickets.filter((t) => ACTIVE.includes(t.status));
  const called = tickets.filter((t) => t.status === "called");
  const finished = tickets.filter((t) => t.status === "finished");
  const absent = tickets.filter((t) => t.status === "absent");
  const waits = waiting.map((t) => ({ t, min: minutes(t.createdAt, now), target: targetOf(t) }));
  const longest = waits.reduce<(typeof waits)[number] | null>((m, w) => (m === null || w.min > m.min ? w : m), null);
  const above = waits.filter((w) => w.target !== null && w.min > w.target).sort((a, b) => b.min - a.min);

  const closedCount = finished.length + tickets.filter((t) => CLOSED_OTHER.includes(t.status)).length;
  const hourAgo = new Date(now.getTime() - HOUR_MS);

  // ---- etapas (cada serviço com senha hoje ou sala vinculada)
  const stageIds = new Set<number>([...tickets.map((t) => t.serviceId), ...input.rooms.flatMap((r) => r.serviceIds)]);
  const stages = [...stageIds]
    .filter((id) => services.has(id))
    .map((id) => {
      const svc = services.get(id)!;
      const w = waits.filter((x) => x.t.serviceId === id);
      const rooms = input.rooms.filter((r) => r.serviceIds.includes(id));
      const maxWait = w.reduce((m, x) => Math.max(m, x.min), 0);
      const target = w.reduce<number | null>((m, x) => (x.target !== null && (m === null || x.target < m) ? x.target : m), null)
        ?? resolveTarget(targets, { serviceId: id, unitId: tickets[0]?.unitId ?? 0, isPriority: false, serviceSlaMinutes: svc.slaMinutes });
      return {
        serviceId: id,
        name: svc.name,
        waiting: w.length,
        inService: active.filter((t) => t.serviceId === id).length,
        avgWaitMin: round(avg(w.map((x) => x.min))),
        maxWaitMin: round(maxWait),
        roomsOpen: rooms.filter((r) => r.hasOperator).length,
        roomsTotal: rooms.length,
        level: levelFor(maxWait, target),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));

  // ---- salas
  const rooms = input.rooms.map((r) => {
    const mine = active.filter((t) => t.roomId === r.id);
    const paused = mine.find((t) => t.status === "paused");
    const busy = mine.find((t) => t.status !== "paused");
    let state: RoomState;
    let line: string;
    if (!r.hasOperator) {
      state = "fech";
      line = "Sem operador";
    } else if (busy) {
      state = "at";
      line = `${r.operatorName ?? "Operador"} · ${busy.ticketNumber}`;
    } else if (paused) {
      state = "pausa";
      line = `Em pausa há ${round(minutes(paused.pausedAt ?? paused.updatedAt, now))} min`;
    } else {
      state = "livre";
      line = `${r.operatorName ?? "Operador"} · livre`;
    }
    // Atendimentos concluídos hoje na sala; tempo = chamada -> conclusão (updatedAt da senha finalizada).
    const done = finished.filter((t) => t.roomId === r.id);
    const durations = done.filter((t) => t.calledAt !== null).map((t) => minutes(t.calledAt!, t.updatedAt));
    return {
      id: r.id,
      name: r.name,
      state,
      line,
      pausedMin: state === "pausa" ? round(minutes(paused!.pausedAt ?? paused!.updatedAt, now)) : null,
      attended: done.length,
      avgServiceMin: durations.length ? round(avg(durations)) : null,
    };
  });

  // ---- alertas
  const alerts: { kind: AlertKind; title: string; text: string; target: "fila" | "salas" }[] = [];
  if (above.length) {
    const top = above.slice(0, 2).map((w) => `${w.t.ticketNumber} (${round(w.min)} min)`).join(" e ");
    const where = [...new Set(above.slice(0, 2).map((w) => services.get(w.t.serviceId)?.name).filter(Boolean))].join(", ");
    alerts.push({
      kind: "crit",
      title: above.length === 1 ? "1 senha acima da meta de espera" : `${above.length} senhas acima da meta de espera`,
      text: where ? `${top} em ${where}` : top,
      target: "fila",
    });
  }
  for (const r of rooms.filter((x) => x.state === "pausa").sort((a, b) => (b.pausedMin ?? 0) - (a.pausedMin ?? 0)).slice(0, 2)) {
    alerts.push({ kind: "aviso", title: `${r.name} em pausa há ${r.pausedMin} min`, text: "Confira se a fila está crescendo", target: "salas" });
  }

  // ---- ritmo do dia (acumulado por hora, desde a primeira senha)
  const firstHour = Math.floor(Math.min(now.getTime(), ...tickets.map((t) => t.createdAt.getTime())) / HOUR_MS) * HOUR_MS;
  const series: { at: string; emitted: number; finished: number }[] = [];
  for (let h = firstHour; h <= now.getTime(); h += HOUR_MS) {
    const end = Math.min(h + HOUR_MS, now.getTime() + 1);
    series.push({
      at: new Date(h).toISOString(),
      emitted: tickets.filter((t) => t.createdAt.getTime() < end).length,
      finished: finished.filter((t) => t.updatedAt.getTime() < end).length,
    });
  }
  const evaluated = tickets
    .filter((t) => t.calledAt !== null)
    .map((t) => ({ wait: minutes(t.createdAt, t.calledAt!), target: targetOf(t) }))
    .filter((x) => x.target !== null);
  const withinPct = evaluated.length ? round((evaluated.filter((x) => x.wait <= x.target!).length / evaluated.length) * 100) : null;

  return {
    generatedAt: now.toISOString(),
    kpis: {
      waiting: waiting.length,
      waitingPriority: waiting.filter((t) => t.isPriority).length,
      inService: active.length,
      calledNow: called.length,
      avgWaitMin: round(avg(waits.map((w) => w.min))),
      targetMin: waits.length ? waits.reduce<number | null>((m, w) => (w.target !== null && (m === null || w.target < m) ? w.target : m), null) : null,
      maxWait: longest
        ? { minutes: round(longest.min), ticketNumber: longest.t.ticketNumber, serviceName: services.get(longest.t.serviceId)?.name ?? "", aboveTarget: longest.target !== null && longest.min > longest.target }
        : null,
      finished: finished.length,
      finishedPct: closedCount ? round((finished.length / closedCount) * 100) : null,
      absent: absent.length,
      absentLastHour: absent.filter((t) => t.updatedAt >= hourAgo).length,
    },
    stages,
    rooms,
    alerts,
    rhythm: { emitted: tickets.length, finished: finished.length, withinTargetPct: withinPct, series },
  };
}

export type LiveDashboard = ReturnType<typeof buildLiveDashboard>;
