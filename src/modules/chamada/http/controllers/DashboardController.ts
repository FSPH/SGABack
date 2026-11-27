import { Context } from "hono";
import { DashboardModel } from "../../infra/Dashboard.ts";

export class DashboardController {
  static async getSummary(c: Context) {
    try {
      const from = c.req.query("from");
      const to = c.req.query("to");
      const unitId = c.req.query("unitId") ? Number(c.req.query("unitId")) : undefined;

      const stats = await DashboardModel.getSummaryStats({ from, to, unitId });
      return c.json(stats);
    } catch (error: any) {
      console.error("Error in DashboardController.getSummary:", error);
      return c.json({ error: error.message }, 500);
    }
  }

  static async getPerformance(c: Context) {
    try {
      const from = c.req.query("from");
      const to = c.req.query("to");
      const unitId = c.req.query("unitId") ? Number(c.req.query("unitId")) : undefined;

      const performance = await DashboardModel.getPerformanceTrends({ from, to, unitId });
      return c.json(performance);
    } catch (error: any) {
      console.error("Error in DashboardController.getPerformance:", error);
      return c.json({ error: error.message }, 500);
    }
  }
}
