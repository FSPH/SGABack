import { db } from "../../../platform/db/prisma.ts";
import type { WorkflowStepInfo } from "../application/TicketStepMove.ts";

export class WorkflowModel {
  static async findAll() {
    return db().workflow.findMany({
      include: { service: true, steps: true },
      orderBy: { name: "asc" },
    });
  }

  static async findById(id: number) {
    return db().workflow.findUnique({
      where: { id },
      include: { 
        service: true, 
        steps: {
          include: { workflowStepRooms: { include: { room: true } } },
          orderBy: { stepOrder: "asc" }
        }
      }
    });
  }

  static async findByService(serviceId: number) {
    return db().workflow.findFirst({
      where: { serviceId, isActive: true },
      select: { id: true },
    });
  }

  static async getRoomSteps(roomId: number) {
    return db().workflowStep.findMany({
      where: { workflowStepRooms: { some: { roomId } } },
      select: { workflowId: true, stepOrder: true },
      distinct: ["workflowId", "stepOrder"],
    });
  }

  static async getMaxStep(workflowId: number) {
    const agg = await db().workflowStep.aggregate({
      where: { workflowId },
      _max: { stepOrder: true },
    });
    return agg._max.stepOrder ?? 1;
  }

  /** Etapas dos fluxos em 1 query (sem N+1): estrutura reduzida ao que a regra de alcançabilidade precisa. */
  static async stepInfos(workflowIds: number[]): Promise<Map<number, WorkflowStepInfo[]>> {
    const out = new Map<number, WorkflowStepInfo[]>();
    if (workflowIds.length === 0) return out;
    const rows = await db().workflowStep.findMany({
      where: { workflowId: { in: workflowIds } },
      orderBy: { stepOrder: "asc" },
      select: {
        workflowId: true,
        stepOrder: true,
        name: true,
        workflowStepRooms: { select: { room: { select: { isActive: true, serviceRooms: { select: { serviceId: true } } } } } },
      },
    });
    for (const r of rows as any[]) {
      const list = out.get(r.workflowId) ?? [];
      list.push({
        stepOrder: r.stepOrder,
        name: r.name ?? null,
        rooms: (r.workflowStepRooms ?? []).map((w: any) => ({
          isActive: !!w.room?.isActive,
          serviceIds: (w.room?.serviceRooms ?? []).map((sr: { serviceId: number }) => sr.serviceId),
        })),
      });
      out.set(r.workflowId, list);
    }
    return out;
  }
}
