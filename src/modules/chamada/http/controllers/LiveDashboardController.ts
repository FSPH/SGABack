import type { Context } from "hono";
import { LiveDashboardService } from "../../application/LiveDashboardService.ts";
import { RoomReportService } from "../../application/RoomReportService.ts";
import { ROOM_REPORT_PERIODS, type RoomReportPeriod } from "../../domain/roomReport.ts";

const MAX_INT4 = 2_147_483_647;

export class LiveDashboardController {
  static async get(c: Context) {
    const raw = c.req.query("unitId");
    const unitId = raw === undefined || raw === "" ? undefined : Number(raw);
    // Inteiro positivo dentro do int4 do Postgres (acima disso o banco responderia 500).
    if (raw !== undefined && raw !== "" && (!/^\d+$/.test(raw) || !unitId || unitId > MAX_INT4)) {
      return c.json({ error: "validation", issues: [{ path: "unitId", message: "unitId deve ser inteiro positivo" }] }, 400);
    }
    const body = await LiveDashboardService.get(unitId);
    c.header("Cache-Control", "no-store");
    return c.json(body);
  }

  /** GET /api/live/rooms?period=today|week|month|custom&from&to&unitId&serviceId */
  static async rooms(c: Context) {
    const raw = c.req.query("unitId");
    const unitId = raw === undefined || raw === "" ? undefined : Number(raw);
    if (raw !== undefined && raw !== "" && (!/^\d+$/.test(raw) || !unitId || unitId > MAX_INT4)) {
      return c.json({ error: "validation", issues: [{ path: "unitId", message: "unitId deve ser inteiro positivo" }] }, 400);
    }
    const rawSvc = c.req.query("serviceId");
    const serviceId = rawSvc === undefined || rawSvc === "" ? undefined : Number(rawSvc);
    if (rawSvc !== undefined && rawSvc !== "" && (!/^\d+$/.test(rawSvc) || !serviceId || serviceId > MAX_INT4)) {
      return c.json({ error: "validation", issues: [{ path: "serviceId", message: "serviceId deve ser inteiro positivo" }] }, 400);
    }
    const period = (c.req.query("period") ?? "today") as RoomReportPeriod;
    if (!ROOM_REPORT_PERIODS.includes(period)) {
      return c.json({ error: "validation", issues: [{ path: "period", message: "period inválido" }] }, 400);
    }
    const result = await RoomReportService.get(period, unitId, c.req.query("from"), c.req.query("to"), serviceId);
    if (result.ok === false) return c.json({ error: "validation", issues: [{ path: result.field, message: result.message }] }, 400);
    c.header("Cache-Control", "no-store");
    return c.json(result.body);
  }
}
