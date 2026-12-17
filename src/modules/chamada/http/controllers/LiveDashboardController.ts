import type { Context } from "hono";
import { LiveDashboardService } from "../../application/LiveDashboardService.ts";
import { RoomReportService } from "../../application/RoomReportService.ts";
import { ROOM_REPORT_PERIODS, type RoomReportPeriod } from "../../domain/roomReport.ts";

const MAX_INT4 = 2_147_483_647;

type IdParam = { ok: true; id: number | undefined } | { ok: false; field: string };

/** Query opcional de id: vazio = ausente; inteiro positivo dentro do int4 do Postgres (acima disso o banco responderia 500). */
function optionalId(c: Context, field: string): IdParam {
  const raw = c.req.query(field);
  if (raw === undefined || raw === "") return { ok: true, id: undefined };
  const id = Number(raw);
  if (!/^\d+$/.test(raw) || !id || id > MAX_INT4) return { ok: false, field };
  return { ok: true, id };
}
const invalidId = (c: Context, field: string) => c.json({ error: "validation", issues: [{ path: field, message: `${field} deve ser inteiro positivo` }] }, 400);

export class LiveDashboardController {
  /** GET /api/live?unitId&serviceId */
  static async get(c: Context) {
    const unit = optionalId(c, "unitId");
    if (unit.ok === false) return invalidId(c, unit.field);
    const service = optionalId(c, "serviceId");
    if (service.ok === false) return invalidId(c, service.field);
    const body = await LiveDashboardService.get(unit.id, service.id);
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
