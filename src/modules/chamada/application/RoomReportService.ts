import { LiveDashboardModel } from "../infra/LiveDashboardModel.ts";
import { AnalyticsModel } from "../infra/AnalyticsModel.ts";
import { buildRoomReport, resolveRoomReportRange, type RoomReportPeriod } from "../domain/roomReport.ts";

export type RoomReportResult =
  | { ok: false; field: string; message: string }
  | {
      ok: true;
      body: {
        period: RoomReportPeriod;
        from: string;
        to: string;
        rows: Array<{ roomId: number; name: string; stage: string; attended: number; avgServiceMin: number | null; absent: number; cancelled: number; operators: string[] }>;
        total: { attended: number; avgServiceMin: number | null; absent: number; cancelled: number };
      };
    };

export class RoomReportService {
  /** Atendimentos por sala no período. Sem PII de cliente; nomes só de equipe (operator_directory). */
  static async get(period: RoomReportPeriod, unitId: number | undefined, fromStr?: string, toStr?: string, now = new Date(), serviceId?: number): Promise<RoomReportResult> {
    const range = resolveRoomReportRange(period, now, fromStr, toStr);
    if (range.ok === false) return { ok: false, field: range.field, message: range.message };
    const [allRooms, allServices] = await Promise.all([LiveDashboardModel.rooms(unitId), LiveDashboardModel.services(unitId)]);
    // Filtro por serviço: só as salas que atendem o serviço, com a etapa dele.
    const rooms = serviceId ? allRooms.filter((r) => r.serviceIds.includes(serviceId)) : allRooms;
    const services = serviceId ? allServices.filter((s) => s.id === serviceId) : allServices;
    const serviceName = new Map(services.map((s) => [s.id, s.name]));
    const reportRooms = rooms.map((r) => ({
      id: r.id,
      name: r.name,
      stages: [...new Set(r.serviceIds.map((id) => serviceName.get(id)).filter((n): n is string => !!n))],
    }));
    const events = await LiveDashboardModel.roomEvents(range.from, range.to, rooms.map((r) => r.id), serviceId);
    const report = buildRoomReport(reportRooms, events);
    const ids = [...new Set(report.rows.flatMap((r) => r.operatorIds))];
    const names = await AnalyticsModel.fetchOperatorNames(ids);
    return {
      ok: true,
      body: {
        period,
        from: range.from.toISOString(),
        to: range.to.toISOString(),
        rows: report.rows.map(({ operatorIds, ...r }) => ({ ...r, operators: operatorIds.map((id) => names.get(id) ?? `Operador #${id}`).sort((a, b) => a.localeCompare(b, "pt-BR")) })),
        total: report.total,
      },
    };
  }
}
