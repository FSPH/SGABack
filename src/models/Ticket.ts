import type { Prisma } from "@prisma/client";
import { db } from "../lib/prisma.ts";
import { getStartOfToday } from "../lib/dateUtils";

export class TicketModel {
  static async findWaitingToday() {
    const startOfDay = getStartOfToday();
    return db().ticket.findMany({
      where: { 
        status: "waiting",
        createdAt: { gte: startOfDay }
      },
      orderBy: [{ isPriority: "desc" }, { createdAt: "asc" }],
      include: { service: true },
      take: 200,
    });
  }

  static async findById(id: number) {
    return db().ticket.findUnique({
      where: { id },
      include: { service: true, unit: true, room: true }
    });
  }

  static async countByServiceToday(serviceId: number, tx?: Prisma.TransactionClient) {
    const startOfDay = getStartOfToday();
    return (tx ?? db()).ticket.count({
      where: { 
        serviceId, 
        createdAt: { gte: startOfDay } 
      },
    });
  }

  static async create(data: any, tx?: Prisma.TransactionClient) {
    return (tx ?? db()).ticket.create({
      data
    });
  }

  static async updateStatus(id: number, status: string, additionalData: any = {}) {
    console.log(`[TicketModel.updateStatus] id=${id} status=${status} additionalData=${JSON.stringify(additionalData)}`);
    return db().ticket.update({
      where: { id },
      data: {
        status,
        ...additionalData
      }
    });
  }

  static async markOldAsLost() {
    const startOfToday = getStartOfToday();
    return db().ticket.updateMany({
      where: {
        status: { in: ["waiting", "called", "paused", "in_service"] },
        createdAt: { lt: startOfToday }
      },
      data: { status: "perdida" }
    });
  }
}
