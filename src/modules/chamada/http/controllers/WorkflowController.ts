import { Context } from "hono";
import { db } from "../../../../platform/db/prisma.ts";
import { broadcastUpdate } from "../../infra/realtime/websocket";
import { uniqueIds } from "../../domain/ids.ts";

/** UNIQUE (workflow_id, step_order) no banco: ordem repetida no corpo vira 400 antes de gravar. */
export function hasDuplicateStepOrder(steps: unknown): boolean {
  if (!Array.isArray(steps)) return false;
  const orders = steps.map((s: any) => Number(s?.step_order));
  return new Set(orders).size !== orders.length;
}

const DUPLICATE_STEP_ORDER = { success: false, code: "DUPLICATE_STEP_ORDER", error: "Duas etapas com a mesma ordem" };

export class WorkflowController {
  static async listWorkflows(c: Context) {
    const prisma = db();
    const data = await prisma.workflow.findMany({
      orderBy: { name: "asc" },
      include: {
        service: true,
        steps: {
          orderBy: { stepOrder: "asc" },
          include: { workflowStepRooms: { include: { room: true } } },
        },
      },
    });

    return c.json(
      data.map((w: any) => ({
        id: w.id,
        name: w.name,
        description: w.description,
        service_id: w.serviceId,
        is_active: w.isActive ? 1 : 0,
        service_name: w.service?.name,
        service_prefix: w.service?.prefix,
        service_color: w.service?.color,
        steps: w.steps.map((step: any) => ({
          id: step.id,
          name: step.name,
          step_order: step.stepOrder,
          is_optional: step.isOptional ? 1 : 0,
          rooms: step.workflowStepRooms.map((ws: any) => ({
            id: ws.room.id,
            name: ws.room.name,
            room_type: ws.room.roomType,
            can_finalize: (ws.room as any).canFinalize ? 1 : 0,
          })),
        })),
      }))
    );
  }

  static async createWorkflow(c: Context) {
    const prisma = db();
    const { name, description, is_active, service_id, steps } = await c.req.json();
    if (hasDuplicateStepOrder(steps)) return c.json(DUPLICATE_STEP_ORDER, 400);

    const workflow = await prisma.workflow.create({
      data: {
        name,
        description: description ?? null,
        isActive: !!is_active,
        serviceId: service_id ?? null,
        steps: {
          create:
            steps?.map((step: any) => ({
              serviceId: service_id ?? 1,
              name: step.name,
              stepOrder: step.step_order,
              isOptional: !!step.is_optional,
              workflowStepRooms: {
                create: uniqueIds(step.room_ids).map((roomId) => ({ roomId })),
              },
            })) ?? [],
        },
      },
    });

    await broadcastUpdate(null, { type: "workflows_updated" });
    return c.json({ id: workflow.id, success: true });
  }

  static async updateWorkflow(c: Context) {
    const prisma = db();
    const id = Number(c.req.param("id"));
    const { name, description, is_active, service_id, steps } = await c.req.json();
    if (hasDuplicateStepOrder(steps)) return c.json(DUPLICATE_STEP_ORDER, 400);

    await prisma.workflow.update({
      where: { id },
      data: {
        name,
        description: description ?? null,
        isActive: !!is_active,
        serviceId: service_id ?? null,
        steps: {
          deleteMany: {},
          create:
            steps?.map((step: any) => ({
              serviceId: service_id ?? 1,
              name: step.name,
              stepOrder: step.step_order,
              isOptional: !!step.is_optional,
              workflowStepRooms: {
                create: uniqueIds(step.room_ids).map((roomId) => ({ roomId })),
              },
            })) ?? [],
        },
      },
    });

    await broadcastUpdate(null, { type: "workflows_updated" });
    return c.json({ success: true });
  }

  static async deleteWorkflow(c: Context) {
    const id = Number(c.req.param("id"));
    await db().workflow.delete({ where: { id } });
    await broadcastUpdate(null, { type: "workflows_updated" });
    return c.json({ success: true });
  }

  static async toggleWorkflow(c: Context) {
    const prisma = db();
    const id = Number(c.req.param("id"));
    const workflow = await prisma.workflow.findUnique({ where: { id } });
    if (workflow) {
      await prisma.workflow.update({ where: { id }, data: { isActive: !workflow.isActive } });
    }
    await broadcastUpdate(null, { type: "workflows_updated" });
    return c.json({ success: true });
  }
}
