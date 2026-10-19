import { Hono } from "hono";
import { DashboardController } from "../controllers/DashboardController.ts";
import authMiddleware from "../utils/authMiddleware.ts";
import requireAdmin from "../utils/requireAdmin.ts";

const dashboard = new Hono();

dashboard.use(authMiddleware);
// Consumido apenas pelas telas administrativas (SGAFront AdminStats)
dashboard.use(requireAdmin);

dashboard.get("/summary", DashboardController.getSummary);
dashboard.get("/performance", DashboardController.getPerformance);

export default dashboard;
