import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

const prismaMock: any = { workflow: { create: vi.fn(), update: vi.fn() } };
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));
vi.mock("../../infra/realtime/websocket", () => ({ broadcastUpdate: vi.fn() }));

const { WorkflowController, hasDuplicateStepOrder } = await import("./WorkflowController.ts");
const app = new Hono();
app.post("/workflows", WorkflowController.createWorkflow);
app.put("/workflows/:id", WorkflowController.updateWorkflow);
const send = (method: string, path: string, body: unknown) =>
  app.request(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.workflow.create.mockResolvedValue({ id: 1 });
  prismaMock.workflow.update.mockResolvedValue({ id: 1 });
});

describe("WorkflowController: UNIQUE (workflow_id, step_order) e salas sem duplicata", () => {
  it("hasDuplicateStepOrder", () => {
    expect(hasDuplicateStepOrder([{ step_order: 1 }, { step_order: 2 }])).toBe(false);
    expect(hasDuplicateStepOrder([{ step_order: 1 }, { step_order: 1 }])).toBe(true);
    expect(hasDuplicateStepOrder(undefined)).toBe(false);
    expect(hasDuplicateStepOrder([{ step_order: 1 }, { step_order: "1" }])).toBe(true);
  });

  it.each([
    ["POST", "/workflows"],
    ["PUT", "/workflows/1"],
  ])("%s com ordem repetida => 400 DUPLICATE_STEP_ORDER sem gravar", async (method, path) => {
    const res = await send(method, path, { name: "W", steps: [{ step_order: 1 }, { step_order: 1 }] });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("DUPLICATE_STEP_ORDER");
    expect(prismaMock.workflow.create).not.toHaveBeenCalled();
    expect(prismaMock.workflow.update).not.toHaveBeenCalled();
  });

  it("salas repetidas na etapa são gravadas uma vez", async () => {
    const res = await send("POST", "/workflows", { name: "W", service_id: 2, steps: [{ step_order: 1, room_ids: [5, 5, 6] }] });
    expect(res.status).toBe(200);
    const step = prismaMock.workflow.create.mock.calls[0][0].data.steps.create[0];
    expect(step.workflowStepRooms.create).toEqual([{ roomId: 5 }, { roomId: 6 }]);
  });
});
