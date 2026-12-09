import { Hono } from "hono";
import { DashboardController } from "../controllers/DashboardController.ts";
import authMiddleware from "../../../../platform/auth/authMiddleware.ts";
import { PERM as P, requirePermission } from "../middleware/guards.ts";

const dashboard = new Hono();

dashboard.use(authMiddleware);
// Consumido apenas pelas telas administrativas (SGAFront AdminStats): indicadores
dashboard.use(requirePermission(P.ANALYTICS_LER));

dashboard.get("/summary", DashboardController.getSummary);
dashboard.get("/performance", DashboardController.getPerformance);

export default dashboard;
