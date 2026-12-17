import { LiveDashboardModel } from "../infra/LiveDashboardModel.ts";
import { AnalyticsModel } from "../infra/AnalyticsModel.ts";
import { buildRoomReport, buildOperatorReport, resolveRoomReportRange, type RoomReportPeriod } from "../domain/roomReport.ts";

export type RoomReportResult =
  | { ok: false; field: string; message: string }
  | {
      ok: true;
      body: {
        period: RoomReportPeriod;
        from: string;
        to: string;
        rows: Array<{ roomId: number; name: string; stage: string; attended: number; avgServiceMin: number | null; absent: number; cancelled: number; operators: string[] }>;
        operatorRows: Array<{ operatorId: number; operatorName: string; roomId: number; roomName: string; stage: string; attended: number; cancelled: number; absent: number; avgServiceMin: number | null; avgCallToStartMin: number | null }>;
        total: { attended: number; avgServiceMin: number | null; absent: number; cancelled: number };
      };
    };

export class RoomReportService {
  /** Atendimentos por sala no período. Sem PII de cliente; nomes só de equipe (operator_directory). */
  static async get(period: RoomReportPeriod, unitId: number | undefined, fromStr?: string, toStr?: string, serviceId?: number, now = new Date()): Promise<RoomReportResult> {
    const range = resolveRoomReportRange(period, now, fromStr, toStr);
    if (range.ok === false) return { ok: false, field: range.field, message: range.message };
    const [allRooms, allServices] = await Promise.all([LiveDashboardModel.rooms(unitId), LiveDashboardModel.services(unitId)]);
    // Filtro por serviço: só as salas que atendem o serviço, com a etapa dele.
    const rooms = serviceId ? allRooms.filter((r) => r.serviceIds.includes(serviceId)) : allRooms;
    const services = serviceId ? allServices.filter((s) => s.id === serviceId) : allServices;
    const serviceName = new Map(services.map((s) => [s.id, s.name]));
    const filteredRooms = serviceId != null ? rooms.filter((r) => r.serviceIds.includes(serviceId)) : rooms;
    const reportRooms = filteredRooms.map((r) => ({
      id: r.id,
      name: r.name,
      stages: [...new Set(r.serviceIds.map((id) => serviceName.get(id)).filter((n): n is string => !!n))],
    }));
    const events = await LiveDashboardModel.roomEvents(range.from, range.to, filteredRooms.map((r) => r.id));
    const report = buildRoomReport(reportRooms, events);
    const opReport = buildOperatorReport(reportRooms, events);
    const ids = [...new Set([...report.rows.flatMap((r) => r.operatorIds), ...opReport.map((r) => r.operatorId)])];
    const names = await AnalyticsModel.fetchOperatorNames(ids);
    return {
      ok: true,
      body: {
        period,
        from: range.from.toISOString(),
        to: range.to.toISOString(),
        rows: report.rows.map(({ operatorIds, ...r }) => ({ ...r, operators: operatorIds.map((id) => names.get(id) ?? `Operador #${id}`).sort((a, b) => a.localeCompare(b, "pt-BR")) })),
        operatorRows: opReport.map((r) => ({ ...r, operatorName: names.get(r.operatorId) ?? `Operador #${r.operatorId}` })),
        total: report.total,
      },
    };
  }
}
