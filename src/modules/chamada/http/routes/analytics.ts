import { Hono } from "hono";
import { AnalyticsController } from "../controllers/AnalyticsController.ts";
import authMiddleware from "../../../../platform/auth/authMiddleware.ts";
import { PERM as P, requirePermission } from "../middleware/guards.ts";

const analytics = new Hono();

analytics.use(authMiddleware);
// Por permissão (sem escopo por unidade: limitação documentada; o escopo é a EMPRESA, no db()/SQL)
const read = requirePermission(P.ANALYTICS_LER);

analytics.get("/kpis", read, AnalyticsController.kpis);
analytics.get("/timeseries", read, AnalyticsController.timeseries);
analytics.get("/demand", read, AnalyticsController.demand);
analytics.get("/sla", read, AnalyticsController.sla);
analytics.get("/sla/steps", read, AnalyticsController.slaSteps);
analytics.get("/sla/operators", read, AnalyticsController.slaOperators);
analytics.get("/export", requirePermission(P.ANALYTICS_EXPORTAR), AnalyticsController.export);
analytics.get("/targets", read, AnalyticsController.getTargets);
analytics.put("/targets", requirePermission(P.ANALYTICS_METAS_GERIR), AnalyticsController.updateTargets);

export default analytics;
