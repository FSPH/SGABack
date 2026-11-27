import { Hono } from "hono";
import { AnalyticsController } from "../controllers/AnalyticsController.ts";
import authMiddleware from "../../../../platform/auth/authMiddleware.ts";
import requireAdmin from "../../../../platform/auth/requireAdmin.ts";

const analytics = new Hono();

analytics.use(authMiddleware);
// Somente administradores (sem escopo por unidade: limitação documentada)
analytics.use(requireAdmin);

analytics.get("/kpis", AnalyticsController.kpis);
analytics.get("/timeseries", AnalyticsController.timeseries);
analytics.get("/demand", AnalyticsController.demand);
analytics.get("/sla", AnalyticsController.sla);
analytics.get("/sla/steps", AnalyticsController.slaSteps);
analytics.get("/sla/operators", AnalyticsController.slaOperators);
analytics.get("/export", AnalyticsController.export);
analytics.get("/targets", AnalyticsController.getTargets);
analytics.put("/targets", AnalyticsController.updateTargets);

export default analytics;
