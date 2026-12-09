import { Hono } from "hono";
import { OperatorController } from "../controllers/OperatorController.ts";
import authMiddleware from "../../../../platform/auth/authMiddleware.ts";
import { PERM as P, requirePermission } from "../middleware/guards.ts";
import { requireNumericId } from "../../../../platform/http/params.ts";

const operator = new Hono();

operator.use(authMiddleware);
// Operar a chamada (ocupar sala, chamar, atender). No modo barramento todo link da aplicação concede chamada.operar.
operator.use(requirePermission(P.CHAMADA_OPERAR));

// :id precisa ser inteiro positivo (400 em vez de NaN no banco)
operator.use("/rooms/:id", requireNumericId);
operator.use("/rooms/:id/*", requireNumericId);
operator.use("/tickets/:id/*", requireNumericId);

// Get operator state
operator.get("/state", OperatorController.getState);

// Claim/release room ownership
operator.post("/rooms/:id/claim", OperatorController.claimRoom);
operator.post("/rooms/:id/release", OperatorController.releaseRoom);
// Heartbeat de ocupação (excluído da auditoria no authMiddleware)
operator.post("/rooms/:id/heartbeat", OperatorController.roomHeartbeat);

// Motivos de cancelamento da sala
operator.get("/rooms/:id/cancel-reasons", OperatorController.getRoomCancelReasons);

// Call next ticket
operator.post("/call-next", OperatorController.callNext);

// Call specific ticket
operator.post("/tickets/:id/call", OperatorController.callTicket);

// Recall ticket
operator.post("/tickets/:id/recall", OperatorController.recallTicket);

// Finish service
operator.post("/tickets/:id/finish", OperatorController.finishService);

// Actions
operator.post("/tickets/:id/start", OperatorController.startService);
operator.post("/tickets/:id/pause", OperatorController.pauseService);
operator.post("/tickets/:id/resume", OperatorController.resumeService);
operator.post("/tickets/:id/absent", OperatorController.markAbsent);
operator.post("/tickets/:id/cancel", OperatorController.cancelTicket);
operator.post("/tickets/:id/forward", OperatorController.forwardTicket);

export default operator;
