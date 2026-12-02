import { Hono } from "hono";
import { WorkflowController } from "../controllers/WorkflowController.ts";
import authMiddleware from "../../../../platform/auth/authMiddleware.ts";
import requireAdmin from "../../../../platform/auth/requireAdmin.ts";

const workflows = new Hono();

workflows.use(authMiddleware);

workflows.get("/", WorkflowController.listWorkflows);
// Leitura: qualquer autenticado (operador consulta). Mutações: somente administrador.
workflows.post("/", requireAdmin, WorkflowController.createWorkflow);
workflows.put("/:id", requireAdmin, WorkflowController.updateWorkflow);
workflows.patch("/:id/steps/:stepId", requireAdmin, WorkflowController.updateStep);
workflows.delete("/:id", requireAdmin, WorkflowController.deleteWorkflow);
workflows.post("/:id/toggle", requireAdmin, WorkflowController.toggleWorkflow);

export default workflows;
