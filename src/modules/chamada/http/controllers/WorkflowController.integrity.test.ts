import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

const countAll = { count: async ({ where }: any) => (Array.isArray(where.id?.in) ? where.id.in.length : 1) };
const prismaMock: any = { workflow: { create: vi.fn(), update: vi.fn() }, service: { ...countAll }, room: { ...countAll } };
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));
vi.mock("../../infra/realtime/websocket", () => ({ broadcastUpdate: vi.fn() }));

const { WorkflowController, hasDuplicateStepOrder, alternationOf } = await import("./WorkflowController.ts");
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

describe("WorkflowController.updateStep (edição granular de uma etapa)", () => {
  const tx: any = { workflowStep: { update: vi.fn() }, workflowStepRoom: { deleteMany: vi.fn(), createMany: vi.fn() } };
  const app2 = new Hono();
  app2.patch("/workflows/:id/steps/:stepId", WorkflowController.updateStep);
  const patch = (path: string, body: unknown) =>
    app2.request(path, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  beforeEach(() => {
    prismaMock.workflowStep = { findFirst: vi.fn(async () => ({ id: 7 })) };
    prismaMock.room = { count: vi.fn(async ({ where }: any) => where.id.in.length) };
    prismaMock.$transaction = vi.fn(async (fn: any) => fn(tx));
  });

  it("troca só o conjunto de salas: remove as que saíram e cria só as novas, sem tocar nos demais campos", async () => {
    const res = await patch("/workflows/1/steps/7", { room_ids: [3, 3, 4] });
    expect(res.status).toBe(200);
    expect(tx.workflowStep.update).not.toHaveBeenCalled();
    expect(tx.workflowStepRoom.deleteMany).toHaveBeenCalledWith({ where: { workflowStepId: 7, roomId: { notIn: [3, 4] } } });
    expect(tx.workflowStepRoom.createMany).toHaveBeenCalledWith({
      data: [{ workflowStepId: 7, roomId: 3 }, { workflowStepId: 7, roomId: 4 }],
      skipDuplicates: true,
    });
  });

  it("altera nome e opcional; campo ausente não muda", async () => {
    const res = await patch("/workflows/1/steps/7", { name: "  Triagem ", is_optional: 1 });
    expect(res.status).toBe(200);
    expect(tx.workflowStep.update).toHaveBeenCalledWith({ where: { id: 7 }, data: { name: "Triagem", isOptional: true } });
    expect(tx.workflowStepRoom.deleteMany).not.toHaveBeenCalled();
  });

  it.each([
    [{ name: "   " }, "INVALID_STEP_NAME"],
    [{ room_ids: [] }, "STEP_NEEDS_ROOM"],
    [{ room_ids: "x" }, "STEP_NEEDS_ROOM"],
  ])("corpo %j => 400 %s sem gravar", async (body, code) => {
    const res = await patch("/workflows/1/steps/7", body);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe(code);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it("etapa de outro fluxo => 404; sala inexistente => 400; ids inválidos => 400", async () => {
    prismaMock.workflowStep.findFirst.mockResolvedValueOnce(null);
    expect((await patch("/workflows/1/steps/7", { name: "A" })).status).toBe(404);
    prismaMock.room.count.mockResolvedValueOnce(0);
    expect((await patch("/workflows/1/steps/7", { room_ids: [99] })).status).toBe(400);
    expect((await patch("/workflows/abc/steps/7", { name: "A" })).status).toBe(400);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });
});

describe("alternância por etapa", () => {
  it("alternationOf: inteiro de 0 a 100; resto = sem regra própria (null)", () => {
    expect(alternationOf(0)).toBe(0);
    expect(alternationOf("3")).toBe(3);
    expect(alternationOf(100)).toBe(100);
    for (const bad of [101, -1, 1.5, "", "x", null, undefined, NaN]) expect(alternationOf(bad)).toBeNull();
  });

  it("criação grava a alternância de cada etapa", async () => {
    const res = await send("POST", "/workflows", { name: "W", service_id: 2, steps: [{ step_order: 1, room_ids: [5], priority_alternation_count: 3 }, { step_order: 2, room_ids: [6] }] });
    expect(res.status).toBe(200);
    const steps = prismaMock.workflow.create.mock.calls.at(-1)[0].data.steps.create;
    expect(steps.map((s: any) => s.priorityAlternationCount)).toEqual([3, null]);
  });
});
