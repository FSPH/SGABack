import { Hono } from "hono";
import { WorkflowController } from "../controllers/WorkflowController.ts";
import authMiddleware from "../../../../platform/auth/authMiddleware.ts";
import { PERM as P, requirePermission, requireReferenceRead } from "../middleware/guards.ts";

const workflows = new Hono();

workflows.use(authMiddleware);

// Leitura: telas de operação (app.acessar + admin.referencias.ler) ou cadastros.fluxos.ler. Mutações: cadastros.fluxos.escrever.
const write = requirePermission(P.CADASTROS_FLUXOS_ESCREVER);

workflows.get("/", requireReferenceRead(P.CADASTROS_FLUXOS_LER), WorkflowController.listWorkflows);
workflows.post("/", write, WorkflowController.createWorkflow);
workflows.put("/:id", write, WorkflowController.updateWorkflow);
workflows.patch("/:id/steps/:stepId", write, WorkflowController.updateStep);
workflows.delete("/:id", write, WorkflowController.deleteWorkflow);
workflows.post("/:id/toggle", write, WorkflowController.toggleWorkflow);

export default workflows;
