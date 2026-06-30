import { Hono } from "hono";
import { WorkflowController } from "../controllers/WorkflowController.ts";
import authMiddleware from "../utils/authMiddleware.ts";

const workflows = new Hono();

workflows.use(authMiddleware)

workflows.get("/", WorkflowController.listWorkflows);
workflows.post("/", WorkflowController.createWorkflow);
workflows.put("/:id", WorkflowController.updateWorkflow);
workflows.delete("/:id", WorkflowController.deleteWorkflow);
workflows.post("/:id/toggle", WorkflowController.toggleWorkflow);

export default workflows;
