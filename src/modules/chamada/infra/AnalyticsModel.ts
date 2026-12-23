import { Prisma } from "@prisma/client";
import { db } from "../../../platform/db/prisma.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";
import type { AnalyticsFilters, Period } from "../domain/analytics/filters.ts";
import type { CohortRow } from "../domain/analytics/sla.ts";
import type { TimelineEvent } from "../domain/analytics/workflowTimings.ts";

/**
 * Consultas do analytics. Todo SQL é parametrizado (Prisma.sql / tagged template), sem concatenação.
 * MULTI-TENANT: cada statement filtra `empresa_operadora_id` da empresa do contexto (raw SQL não passa pela extensão do Prisma);
 * o teste de arquitetura (architecture.test.ts) falha se um statement sobre tabela escopada não citá-lo.
 * Colunas de `tickets` em camelCase ("createdAt") vs snake_case seguem o schema.prisma real.
 * `tickets.createdAt/called_at/...` são `timestamp` SEM tz gravados em UTC: as fronteiras são enviadas
 * como texto 'YYYY-MM-DD HH:MM:SS.mmm' com cast ::timestamp (evita conversão pelo fuso da sessão).
 */

export const COHORT_LIMIT = 250_000;
const STATEMENT_TIMEOUT_MS = 10_000;

export type DemandMetric = "issued" | "called" | "finished";

export interface DemandRow { dow: number; hour: number; count: number }

const naive = (d: Date) => d.toISOString().replace("T", " ").replace("Z", "");

/** Erro de tabela inexistente (42P01) para a tabela `name`: a migration correspondente ainda não foi aplicada. */
export function isMissingTable(e: unknown, name: string): boolean {
  const err = e as { code?: string; meta?: { code?: string; message?: string }; message?: string };
  const msg = `${err?.message ?? ""} ${err?.meta?.message ?? ""}`;
  const named = msg.match(/relation "?([\w.]+?)"? does not exist/i);
  // Se a mensagem nomeia a relação, ela precisa ser a pedida (outra tabela ausente não deve mascarar erro real).
  if (named) return named[1].replace(/^public\./, "") === name;
  return err?.meta?.code === "42P01" || /42P01/.test(msg);
}

/** Tabela ticket_events ausente (migration de eventos ainda não aplicada). */
export function isMissingEventsTable(e: unknown): boolean {
  return isMissingTable(e, "ticket_events");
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

/** Condições adicionais (` AND a AND b`) após o filtro de empresa que cada statement já traz. */
const andOf = (conds: Prisma.Sql[]) => (conds.length ? Prisma.sql` AND ${Prisma.join(conds, " AND ")}` : Prisma.empty);

/** WHERE só com as condições (para subconsultas sem tabela escopada própria, ex.: o filtro de hora sobre `x.local_ts`). */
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
    const empresaId = currentEmpresaId();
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
          FROM ticket_events e WHERE e.ticket_id = t.id AND e.empresa_operadora_id = ${empresaId}
        ) ev ON true`
      : Prisma.empty;

    const raw = await this.run((tx) => tx.$queryRaw<any[]>(Prisma.sql`
      SELECT t.id, t.ticket_number AS "ticketNumber", t.service_id AS "serviceId", s.name AS "serviceName",
             s.sla_minutes AS "serviceSlaMinutes", t.unit_id AS "unitId", u.name AS "unitName", t.is_priority AS "isPriority",
             t.status, t."createdAt" AS "createdAt", t.called_at AS "calledAt", t.started_at AS "startedAt",
             t.finished_at AS "finishedAt", t.workflow_id AS "workflowId", t.current_step AS "currentStep",
             t.customer_name AS "customerName",
             ${eventsSelect}
      FROM tickets t
      JOIN services s ON s.id = t.service_id AND s.empresa_operadora_id = ${empresaId}
      LEFT JOIN units u ON u.id = t.unit_id AND u.empresa_operadora_id = ${empresaId}
      ${eventsJoin}
      WHERE t.empresa_operadora_id = ${empresaId}${andOf(conds)}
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
      unitName: r.unitName === null || r.unitName === undefined ? null : String(r.unitName),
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
      customerName: r.customerName === null || r.customerName === undefined ? null : String(r.customerName),
    };
  }

  /**
   * Linhas do tempo (ticket_events) da MESMA população da coorte (emissão no período + filtros, exceto operatorId:
   * o ranking por operador atribui pelo evento, não pelo último operador do ticket). Só tickets com evento 'created'.
   * O limite é aplicado nos TICKETS (subquery), nunca cortando a linha do tempo de um ticket no meio.
   */
  static async fetchTimelineEvents(
    f: AnalyticsFilters, period: Period
  ): Promise<{ events: TimelineEvent[]; truncated: boolean }> {
    const empresaId = currentEmpresaId();
    const local = Prisma.sql`((t."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${f.timezone}::text)`;
    const conds = [
      Prisma.sql`t."createdAt" >= ${naive(period.fromUtc)}::timestamp`,
      Prisma.sql`t."createdAt" < ${naive(period.toUtc)}::timestamp`,
      ...ticketConditions({ ...f, operatorId: undefined }),
      ...hourCondition(f, local),
      Prisma.sql`EXISTS (SELECT 1 FROM ticket_events ce WHERE ce.ticket_id = t.id AND ce.event_type = 'created' AND ce.empresa_operadora_id = ${empresaId})`,
    ];
    const raw = await this.run((tx) => tx.$queryRaw<any[]>(Prisma.sql`
      SELECT e.id, e.ticket_id AS "ticketId", tk.workflow_id AS "workflowId", tk.service_id AS "serviceId", tk."createdAt" AS "ticketCreatedAt",
             e.event_type AS "eventType", e.occurred_at AS "occurredAt", e.operator_id AS "operatorId", e.step, e.room_id AS "roomId"
      FROM (
        SELECT t.id, t.workflow_id, t.service_id, t."createdAt"
        FROM tickets t
        WHERE t.empresa_operadora_id = ${empresaId}${andOf(conds)}
        ORDER BY t."createdAt" ASC, t.id ASC
        LIMIT ${COHORT_LIMIT + 1}
      ) tk
      JOIN ticket_events e ON e.ticket_id = tk.id AND e.empresa_operadora_id = ${empresaId}
      ORDER BY e.ticket_id ASC, e.occurred_at ASC, e.id ASC
    `));
    return AnalyticsModel.toTimeline(raw);
  }

  /** Converte linhas cruas; se houver mais tickets que o limite, descarta o último (createdAt, id) e sinaliza. */
  static toTimeline(raw: any[]): { events: TimelineEvent[]; truncated: boolean } {
    const tickets = new Map<number, number>(); // ticketId -> createdAt (ms)
    for (const r of raw) tickets.set(Number(r.ticketId), new Date(r.ticketCreatedAt).getTime());
    const truncated = tickets.size > COHORT_LIMIT;
    let dropId: number | null = null;
    if (truncated) {
      let best: [number, number] | null = null;
      for (const [id, ms] of tickets) if (!best || ms > best[1] || (ms === best[1] && id > best[0])) best = [id, ms];
      dropId = best![0];
    }
    const events: TimelineEvent[] = [];
    for (const r of raw) {
      if (dropId !== null && Number(r.ticketId) === dropId) continue;
      events.push({
        id: Number(r.id),
        ticketId: Number(r.ticketId),
        workflowId: r.workflowId === null || r.workflowId === undefined ? null : Number(r.workflowId),
        eventType: String(r.eventType),
        occurredAt: r.occurredAt,
        operatorId: r.operatorId === null || r.operatorId === undefined ? null : Number(r.operatorId),
        step: r.step === null || r.step === undefined ? null : Number(r.step),
        roomId: r.roomId === null || r.roomId === undefined ? null : Number(r.roomId),
        serviceId: r.serviceId === null || r.serviceId === undefined ? null : Number(r.serviceId),
      });
    }
    return { events, truncated };
  }

  /** Nomes de fluxo/etapa (ausentes => o service aplica fallback `Etapa N`). */
  static async fetchStepNames(workflowIds: number[]): Promise<{ workflows: Map<number, string>; steps: Map<string, string> }> {
    const workflows = new Map<number, string>();
    const steps = new Map<string, string>();
    if (workflowIds.length === 0) return { workflows, steps };
    const rows = await db().$queryRaw<any[]>(Prisma.sql`
      SELECT w.id AS "workflowId", w.name AS "workflowName", ws.step_order AS "stepOrder", ws.name AS "stepName"
      FROM workflows w LEFT JOIN workflow_steps ws ON ws.workflow_id = w.id
      WHERE w.empresa_operadora_id = ${currentEmpresaId()} AND w.id IN (${Prisma.join(workflowIds)})
    `);
    for (const r of rows) {
      workflows.set(Number(r.workflowId), String(r.workflowName));
      if (r.stepOrder !== null && r.stepOrder !== undefined && r.stepName) {
        steps.set(`${Number(r.workflowId)}:${Number(r.stepOrder)}`, String(r.stepName));
      }
    }
    return { workflows, steps };
  }

  /** Nomes do diretório de operadores; tabela ausente (migration pendente) => vazio (fallback no service). */
  static async fetchOperatorNames(ids: number[]): Promise<Map<number, string>> {
    const out = new Map<number, string>();
    if (ids.length === 0) return out;
    try {
      const rows = await db().$queryRaw<Array<{ operatorId: number; name: string }>>(Prisma.sql`
        SELECT operator_id AS "operatorId", name FROM operator_directory
        WHERE empresa_operadora_id = ${currentEmpresaId()} AND operator_id IN (${Prisma.join(ids)})
      `);
      for (const r of rows) out.set(Number(r.operatorId), String(r.name));
    } catch (e) {
      if (!isMissingTable(e, "operator_directory")) throw e;
    }
    return out;
  }

  /** Nomes de serviços e salas (para a atividade por operador); ids sem registro ficam de fora (fallback no service). */
  static async fetchServiceAndRoomNames(serviceIds: number[], roomIds: number[]): Promise<{ services: Map<number, string>; rooms: Map<number, string> }> {
    const [services, rooms] = await Promise.all([
      serviceIds.length ? db().service.findMany({ where: { id: { in: serviceIds } }, select: { id: true, name: true } }) : [],
      roomIds.length ? db().room.findMany({ where: { id: { in: roomIds } }, select: { id: true, name: true } }) : [],
    ]);
    return {
      services: new Map<number, string>(services.map((x): [number, string] => [x.id, x.name])),
      rooms: new Map<number, string>(rooms.map((x): [number, string] => [x.id, x.name])),
    };
  }

  /** Primeira data com eventos registrados (null se a tabela estiver vazia). */
  static async eventsSince(): Promise<Date | null> {
    const res = await db().$queryRaw<Array<{ since: Date | null }>>`SELECT MIN(occurred_at) AS since FROM ticket_events WHERE empresa_operadora_id = ${currentEmpresaId()}`;
    return res[0]?.since ?? null;
  }

  /** Demanda por (dia da semana, hora local). issued usa createdAt; called/finished usam a data do evento. */
  static async fetchDemand(
    f: AnalyticsFilters, metric: DemandMetric, useEvents: boolean
  ): Promise<DemandRow[]> {
    const empresaId = currentEmpresaId();
    const tz = f.timezone;
    const tconds = ticketConditions(f);
    const from = naive(f.fromUtc);
    const to = naive(f.toUtc);

    let source: Prisma.Sql;
    if (metric === "issued") {
      const local = Prisma.sql`((t."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${tz}::text)`;
      source = Prisma.sql`
        SELECT ${local} AS local_ts FROM tickets t
        WHERE t.empresa_operadora_id = ${empresaId}${andOf([
          Prisma.sql`t."createdAt" >= ${from}::timestamp`, Prisma.sql`t."createdAt" < ${to}::timestamp`, ...tconds,
        ])}`;
    } else {
      const eventType = metric;
      const fallbackCol = metric === "called" ? Prisma.sql`t.called_at` : Prisma.sql`t.finished_at`;
      const fallbackStatus = metric === "finished" ? [Prisma.sql`t.status IN ('finished', 'unfit')`] : [];
      const fallbackLocal = Prisma.sql`((${fallbackCol} AT TIME ZONE 'UTC') AT TIME ZONE ${tz}::text)`;
      const fallbackNoEvents = useEvents
        ? [Prisma.sql`NOT EXISTS (SELECT 1 FROM ticket_events ce WHERE ce.ticket_id = t.id AND ce.event_type = 'created' AND ce.empresa_operadora_id = ${empresaId})`]
        : [];
      const fromTickets = Prisma.sql`
        SELECT ${fallbackLocal} AS local_ts FROM tickets t
        WHERE t.empresa_operadora_id = ${empresaId}${andOf([
          Prisma.sql`${fallbackCol} >= ${from}::timestamp`, Prisma.sql`${fallbackCol} < ${to}::timestamp`,
          ...fallbackStatus, ...fallbackNoEvents, ...tconds,
        ])}`;
      if (useEvents) {
        source = Prisma.sql`
          SELECT (e.occurred_at AT TIME ZONE ${tz}::text) AS local_ts
          FROM ticket_events e JOIN tickets t ON t.id = e.ticket_id AND t.empresa_operadora_id = ${empresaId}
          WHERE e.empresa_operadora_id = ${empresaId}${andOf([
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
