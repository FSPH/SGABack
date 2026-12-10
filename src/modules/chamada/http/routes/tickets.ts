import { Hono } from "hono";
import { TicketController } from "../controllers/TicketController.ts";
import authMiddleware from "../../../../platform/auth/authMiddleware.ts";
import { PERM as P, requireAnyPermission } from "../middleware/guards.ts";
import { identifyTicketBody, identifyTicketParam, tenantFromResources } from "../middleware/publicTenant.ts";

const tickets = new Hono();

// Fila de espera do dia: autenticada (recepção/operação). A empresa vem do usuário.
tickets.get("/waiting", authMiddleware, requireAnyPermission(P.CHAMADA_RECEPCAO, P.CHAMADA_FILA_LER, P.CHAMADA_OPERAR), TicketController.getWaiting);

// Rotas PÚBLICAS (totem e acompanhamento): a empresa vem do recurso (senha; totem/serviço/unidade do corpo), ver publicTenant.ts.
// Get a single ticket
tickets.get("/:id", tenantFromResources(identifyTicketParam), TicketController.getById);

// Create a new ticket
tickets.post("/", tenantFromResources(identifyTicketBody), TicketController.create);

export default tickets;
