import { Prisma } from "@prisma/client";
import { db } from "../lib/prisma.ts";
import type { AnalyticsFilters, Period } from "../analytics/filters.ts";
import type { CohortRow } from "../analytics/sla.ts";

/**
 * Consultas do analytics. Todo SQL é parametrizado (Prisma.sql / tagged template), sem concatenação.
 * Colunas de `tickets` em camelCase ("createdAt") vs snake_case seguem o schema.prisma real.
 * `tickets.createdAt/called_at/...` são `timestamp` SEM tz gravados em UTC: as fronteiras são enviadas
 * como texto 'YYYY-MM-DD HH:MM:SS.mmm' com cast ::timestamp (evita conversão pelo fuso da sessão).
 */

export const COHORT_LIMIT = 250_000;
const STATEMENT_TIMEOUT_MS = 10_000;

export type DemandMetric = "issued" | "called" | "finished";

export interface DemandRow { dow: number; hour: number; count: number }

const naive = (d: Date) => d.toISOString().replace("T", " ").replace("Z", "");

/** Erro de tabela inexistente (42P01): a migration de ticket_events ainda não foi aplicada. */
export function isMissingEventsTable(e: unknown): boolean {
  const err = e as { code?: string; meta?: { code?: string; message?: string }; message?: string };
  if (err?.meta?.code === "42P01") return true;
  const msg = `${err?.message ?? ""} ${err?.meta?.message ?? ""}`;
  return /42P01/.test(msg) || /relation "?ticket_events"? does not exist/i.test(msg);
}

/** Condições sobre o ticket (alias `t`) comuns a todos os relatórios. */
function ticketConditions(f: AnalyticsFilters): Prisma.Sql[] {
  const c: Prisma.Sql[] = [];
  if (f.unitId !== undefined) c.push(Prisma.sql`t.unit_id = ${f.unitId}`);
  if (f.serviceId !== undefined) c.push(Prisma.sql`t.service_id = ${f.serviceId}`);
  if (f.priority === "priority") c.push(Prisma.sql`t.is_priority = true`);
  if (f.priority === "normal") c.push(Prisma.sql`t.is_priority = false`);
  if (f.priorityType) c.push(Prisma.sql`t.priority_type = ${f.priorityType}`);
  if (f.statuses?.length) c.push(Prisma.sql`t.status IN (${Prisma.join(f.statuses)})`);
  if (f.operatorId !== undefined) c.push(Prisma.sql`t.operator_id = ${f.operatorId}`);
  return c;
}

const whereOf = (conds: Prisma.Sql[]) => (conds.length ? Prisma.sql`WHERE ${Prisma.join(conds, " AND ")}` : Prisma.empty);

function hourCondition(f: AnalyticsFilters, localTs: Prisma.Sql): Prisma.Sql[] {
  return f.hourFrom === undefined
    ? []
    : [Prisma.sql`EXTRACT(HOUR FROM ${localTs}) BETWEEN ${f.hourFrom} AND ${f.hourTo ?? 23}`];
}

export class AnalyticsModel {
  /** Executa com statement_timeout local (consultas pesadas não seguram o pool). */
  private static async run<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return db().$transaction(
      async (tx) => {
        await tx.$executeRaw`SET LOCAL statement_timeout = 10000`;
        return fn(tx);
      },
      { timeout: STATEMENT_TIMEOUT_MS + 5_000, maxWait: 5_000 }
    );
  }

  /** Coorte: tickets EMITIDOS no período (createdAt) com 1ª chamada e flag de eventos. */
  static async fetchCohort(
    f: AnalyticsFilters, period: Period, useEvents: boolean
  ): Promise<{ rows: CohortRow[]; truncated: boolean }> {
    const local = Prisma.sql`((t."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${f.timezone}::text)`;
    const conds = [
      Prisma.sql`t."createdAt" >= ${naive(period.fromUtc)}::timestamp`,
      Prisma.sql`t."createdAt" < ${naive(period.toUtc)}::timestamp`,
      ...ticketConditions(f),
      ...hourCondition(f, local),
    ];
    const eventsSelect = useEvents
      ? Prisma.sql`ev.first_called AS "eventCalledAt", ev.first_started AS "eventStartedAt", COALESCE(ev.has_events, false) AS "hasEvents"`
      : Prisma.sql`NULL::timestamptz AS "eventCalledAt", NULL::timestamptz AS "eventStartedAt", false AS "hasEvents"`;
    const eventsJoin = useEvents
      ? Prisma.sql`LEFT JOIN LATERAL (
          SELECT MIN(e.occurred_at) FILTER (WHERE e.event_type = 'called') AS first_called,
                 MIN(e.occurred_at) FILTER (WHERE e.event_type = 'started') AS first_started,
                 BOOL_OR(e.event_type = 'created') AS has_events
          FROM ticket_events e WHERE e.ticket_id = t.id
        ) ev ON true`
      : Prisma.empty;

    const raw = await this.run((tx) => tx.$queryRaw<any[]>(Prisma.sql`
      SELECT t.id, t.ticket_number AS "ticketNumber", t.service_id AS "serviceId", s.name AS "serviceName",
             s.sla_minutes AS "serviceSlaMinutes", t.unit_id AS "unitId", t.is_priority AS "isPriority",
             t.status, t."createdAt" AS "createdAt", t.called_at AS "calledAt", t.started_at AS "startedAt",
             t.finished_at AS "finishedAt", t.workflow_id AS "workflowId", t.current_step AS "currentStep",
             ${eventsSelect}
      FROM tickets t
      JOIN services s ON s.id = t.service_id
      ${eventsJoin}
      ${whereOf(conds)}
      ORDER BY t."createdAt" ASC, t.id ASC
      LIMIT ${COHORT_LIMIT + 1}
    `));

    const truncated = raw.length > COHORT_LIMIT;
    const rows = (truncated ? raw.slice(0, COHORT_LIMIT) : raw).map(AnalyticsModel.toCohortRow);
    return { rows, truncated };
  }

  /** Fonte por ticket: COALESCE evento -> tickets.called_at/started_at (nunca "não chamada" se called_at é válido). */
  static toCohortRow(r: any): CohortRow {
    const hasEvents = !!r.hasEvents;
    return {
      id: Number(r.id),
      ticketNumber: String(r.ticketNumber),
      serviceId: Number(r.serviceId),
      serviceName: String(r.serviceName),
      serviceSlaMinutes: r.serviceSlaMinutes === null || r.serviceSlaMinutes === undefined ? null : Number(r.serviceSlaMinutes),
      unitId: Number(r.unitId),
      isPriority: !!r.isPriority,
      status: String(r.status),
      createdAt: r.createdAt,
      // Evento primeiro; se o evento 'called' falhou (best-effort) mas tickets.called_at existe, usa o campo da senha.
      firstCalledAt: (hasEvents ? r.eventCalledAt : null) ?? r.calledAt ?? null,
      calledFromTicket: hasEvents && !r.eventCalledAt && !!r.calledAt,
      firstStartedAt: (hasEvents ? r.eventStartedAt : null) ?? r.startedAt ?? null,
      startedAt: r.startedAt ?? null,
      finishedAt: r.finishedAt ?? null,
      workflowId: r.workflowId === null || r.workflowId === undefined ? null : Number(r.workflowId),
      currentStep: r.currentStep === null || r.currentStep === undefined ? null : Number(r.currentStep),
      hasEvents,
    };
  }

  /** Primeira data com eventos registrados (null se a tabela estiver vazia). */
  static async eventsSince(): Promise<Date | null> {
    const res = await db().$queryRaw<Array<{ since: Date | null }>>`SELECT MIN(occurred_at) AS since FROM ticket_events`;
    return res[0]?.since ?? null;
  }

  /** Demanda por (dia da semana, hora local). issued usa createdAt; called/finished usam a data do evento. */
  static async fetchDemand(
    f: AnalyticsFilters, metric: DemandMetric, useEvents: boolean
  ): Promise<DemandRow[]> {
    const tz = f.timezone;
    const tconds = ticketConditions(f);
    const from = naive(f.fromUtc);
    const to = naive(f.toUtc);

    let source: Prisma.Sql;
    if (metric === "issued") {
      const local = Prisma.sql`((t."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${tz}::text)`;
      source = Prisma.sql`
        SELECT ${local} AS local_ts FROM tickets t
        ${whereOf([
          Prisma.sql`t."createdAt" >= ${from}::timestamp`, Prisma.sql`t."createdAt" < ${to}::timestamp`, ...tconds,
        ])}`;
    } else {
      const eventType = metric;
      const fallbackCol = metric === "called" ? Prisma.sql`t.called_at` : Prisma.sql`t.finished_at`;
      const fallbackStatus = metric === "finished" ? [Prisma.sql`t.status IN ('finished', 'unfit')`] : [];
      const fallbackLocal = Prisma.sql`((${fallbackCol} AT TIME ZONE 'UTC') AT TIME ZONE ${tz}::text)`;
      const fallbackNoEvents = useEvents
        ? [Prisma.sql`NOT EXISTS (SELECT 1 FROM ticket_events ce WHERE ce.ticket_id = t.id AND ce.event_type = 'created')`]
        : [];
      const fromTickets = Prisma.sql`
        SELECT ${fallbackLocal} AS local_ts FROM tickets t
        ${whereOf([
          Prisma.sql`${fallbackCol} >= ${from}::timestamp`, Prisma.sql`${fallbackCol} < ${to}::timestamp`,
          ...fallbackStatus, ...fallbackNoEvents, ...tconds,
        ])}`;
      if (useEvents) {
        source = Prisma.sql`
          SELECT (e.occurred_at AT TIME ZONE ${tz}::text) AS local_ts
          FROM ticket_events e JOIN tickets t ON t.id = e.ticket_id
          ${whereOf([
            Prisma.sql`e.event_type = ${eventType}`,
            Prisma.sql`e.occurred_at >= ${from + "+00"}::timestamptz`,
            Prisma.sql`e.occurred_at < ${to + "+00"}::timestamptz`,
            ...tconds,
          ])}
          UNION ALL ${fromTickets}`;
      } else {
        source = fromTickets;
      }
    }

    const hourConds = hourCondition(f, Prisma.sql`x.local_ts`);
    const res = await this.run((tx) => tx.$queryRaw<any[]>(Prisma.sql`
      SELECT EXTRACT(DOW FROM x.local_ts)::int AS dow, EXTRACT(HOUR FROM x.local_ts)::int AS hour, COUNT(*) AS count
      FROM (${source}) x
      ${whereOf(hourConds)}
      GROUP BY 1, 2
      ORDER BY 1, 2
    `));
    return res.map((r) => ({ dow: Number(r.dow), hour: Number(r.hour), count: Number(r.count) }));
  }

  static async listServices() {
    return db().service.findMany({ select: { id: true, name: true, slaMinutes: true }, orderBy: { name: "asc" } });
  }

  static async existingServiceIds(ids: number[]): Promise<Set<number>> {
    if (ids.length === 0) return new Set();
    const rows = await db().service.findMany({ where: { id: { in: ids } }, select: { id: true } });
    return new Set(rows.map((r) => r.id));
  }

  static async existingUnitIds(ids: number[]): Promise<Set<number>> {
    if (ids.length === 0) return new Set();
    const rows = await db().unit.findMany({ where: { id: { in: ids } }, select: { id: true } });
    return new Set(rows.map((r) => r.id));
  }
}
