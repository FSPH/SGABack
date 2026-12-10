import { db } from "../../../platform/db/prisma.ts";
import { getBusinessDayStart } from "../domain/dateUtils.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";

export class DashboardModel {
  static async getSummaryStats(filters: { from?: string; to?: string; unitId?: number }) {
    const prisma = db();
    let startDate = getBusinessDayStart();
    let endDate = new Date();

    if (filters.from) startDate = new Date(filters.from);
    if (filters.to) endDate = new Date(filters.to);

    const baseFilter: any = { createdAt: { gte: startDate, lte: endDate } };
    if (filters.unitId) baseFilter.unitId = filters.unitId;

    const [totalTickets, waiting, inService, finishedToday, lostToday] = await Promise.all([
      prisma.ticket.count({ where: baseFilter }),
      prisma.ticket.count({
        where: {
          ...baseFilter,
          status: { in: ["waiting", "called", "paused", "in_service"] }
        }
      }),
      prisma.ticket.count({
        where: {
          ...baseFilter,
          status: "in_service"
        }
      }),
      prisma.ticket.count({
        where: {
          ...baseFilter,
          status: "finished"
        },
      }),
      prisma.ticket.count({
        where: {
          ...baseFilter,
          status: { in: ["perdido", "perdida"] }
        },
      }),
    ]);

    const empresaId = currentEmpresaId();
    const avgResult = await prisma.$queryRawUnsafe<{ avg_minutes: number }[]>(`
      SELECT AVG((EXTRACT(EPOCH FROM called_at - "createdAt") / 60)) as avg_minutes
      FROM "tickets"
      WHERE called_at IS NOT NULL 
      AND "createdAt" >= $1 AND "createdAt" <= $2 AND empresa_operadora_id = $3
      ${filters.unitId ? 'AND unit_id = $4' : ''}
    `, startDate, endDate, empresaId, ...(filters.unitId ? [filters.unitId] : []));

    const avgServiceResult = await prisma.$queryRawUnsafe<{ avg_minutes: number }[]>(`
      SELECT AVG((EXTRACT(EPOCH FROM finished_at - started_at) / 60)) as avg_minutes
      FROM "tickets"
      WHERE finished_at IS NOT NULL AND started_at IS NOT NULL 
      AND "createdAt" >= $1 AND "createdAt" <= $2 AND empresa_operadora_id = $3
      ${filters.unitId ? 'AND unit_id = $4' : ''}
    `, startDate, endDate, empresaId, ...(filters.unitId ? [filters.unitId] : []));

    return {
      total_tickets: totalTickets,
      waiting,
      in_service: inService,
      finished_today: finishedToday,
      lost_today: lostToday,
      avg_wait_time: avgResult[0]?.avg_minutes || 0,
      avg_service_time: avgServiceResult[0]?.avg_minutes || 0,
    };
  }

  static async getPerformanceTrends(filters: { from?: string; to?: string; unitId?: number }) {
    const prisma = db();
    const now = new Date();
    let startDate = new Date(now);
    startDate.setDate(startDate.getDate() - 7);
    let endDate = new Date(now);

    if (filters.from) startDate = new Date(filters.from);
    if (filters.to) endDate = new Date(filters.to);

    const diffDays = Math.ceil((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24));
    const groupBy = diffDays > 60 ? 'month' : 'day';

    const empresaId = currentEmpresaId();
    const results = await prisma.$queryRawUnsafe<any[]>(`
      SELECT 
        DATE_TRUNC('${groupBy}', "createdAt") as period,
        COUNT(*) as total,
        COUNT(CASE WHEN status = 'finished' THEN 1 END) as finished,
        COUNT(CASE WHEN status IN ('perdida', 'perdido') THEN 1 END) as lost
      FROM "tickets"
      WHERE "createdAt" >= $1 AND "createdAt" <= $2 AND empresa_operadora_id = $3
      ${filters.unitId ? 'AND unit_id = $4' : ''}
      GROUP BY period
      ORDER BY period ASC
    `, startDate, endDate, empresaId, ...(filters.unitId ? [filters.unitId] : []));

    return results.map(r => ({
      label: r.period.toLocaleDateString('pt-BR', { timeZone: 'UTC' }),
      total: Number(r.total),
      finished: Number(r.finished),
      lost: Number(r.lost)
    }));
  }
}
