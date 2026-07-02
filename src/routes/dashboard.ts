import { Hono } from "hono";
import { DashboardController } from "../controllers/DashboardController.ts";
import authMiddleware from "../utils/authMiddleware.ts";

const dashboard = new Hono();

dashboard.use(authMiddleware);

dashboard.get("/summary", DashboardController.getSummary);
dashboard.get("/performance", DashboardController.getPerformance);

export default dashboard;
