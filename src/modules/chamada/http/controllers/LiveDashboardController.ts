import type { Context } from "hono";
import { LiveDashboardService } from "../../application/LiveDashboardService.ts";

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
}
