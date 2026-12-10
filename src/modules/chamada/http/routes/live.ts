import { Hono } from "hono";
import { LiveDashboardController } from "../controllers/LiveDashboardController.ts";
import authMiddleware from "../../../../platform/auth/authMiddleware.ts";
import { PERM as P, requirePermission } from "../middleware/guards.ts";

const live = new Hono();

live.use(authMiddleware);
// Quem vê a fila/painel ao vivo (é a tela inicial; no barramento, todo link da aplicação); o payload não tem PII de cliente.
live.use(requirePermission(P.CHAMADA_FILA_LER));

live.get("/", LiveDashboardController.get);
live.get("/rooms", LiveDashboardController.rooms);

export default live;
