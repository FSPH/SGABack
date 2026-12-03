import { Hono } from "hono";
import { LiveDashboardController } from "../controllers/LiveDashboardController.ts";
import authMiddleware from "../../../../platform/auth/authMiddleware.ts";
import { requireAppAccess } from "../../../../platform/auth/requireAdmin.ts";

const live = new Hono();

live.use(authMiddleware);
// Qualquer perfil com acesso à aplicação (é a tela inicial); o payload não tem PII de cliente.
live.use(requireAppAccess);

live.get("/", LiveDashboardController.get);
live.get("/rooms", LiveDashboardController.rooms);

export default live;
