import { db } from "../../../platform/db/prisma.ts";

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
}
