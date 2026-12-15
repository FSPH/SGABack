import { db } from "../../../platform/db/prisma.ts";
import type { LiveRoom, LiveService, LiveTicket } from "../domain/liveDashboard.ts";

/** Leituras do painel ao vivo (somente colunas sem PII: nunca customerName/notes). */
export class LiveDashboardModel {
  static async tickets(dayStart: Date, unitId?: number, serviceId?: number): Promise<LiveTicket[]> {
    return db().ticket.findMany({
      where: { createdAt: { gte: dayStart }, ...(unitId ? { unitId } : {}), ...(serviceId ? { serviceId } : {}) },
      select: {
        id: true, ticketNumber: true, serviceId: true, unitId: true, isPriority: true, status: true,
        roomId: true, createdAt: true, calledAt: true, pausedAt: true, updatedAt: true,
      },
    });
  }

  static async services(unitId?: number): Promise<LiveService[]> {
    return db().service.findMany({
      where: { isActive: true, ...(unitId ? { OR: [{ unitId }, { unitId: null }] } : {}) },
      select: { id: true, name: true, slaMinutes: true },
    });
  }

  static async rooms(unitId?: number): Promise<LiveRoom[]> {
    const rows = await db().room.findMany({
      where: { isActive: true, ...(unitId ? { unitId } : {}) },
      select: {
        id: true, name: true,
        serviceRooms: { select: { serviceId: true } },
        occupancies: { select: { operatorName: true }, orderBy: { claimedAt: "asc" }, take: 1 },
      },
      orderBy: [{ name: "asc" }],
    });
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      serviceIds: r.serviceRooms.map((s) => s.serviceId),
      operatorName: r.occupancies[0]?.operatorName ?? null,
      hasOperator: r.occupancies.length > 0,
    }));
  }

  /** Eventos de sala no período (sem PII: só ids). Limitado às salas da unidade (e às senhas do serviço) quando informados. */
  static async roomEvents(from: Date, to: Date, roomIds: number[], serviceId?: number) {
    if (roomIds.length === 0) return [];
    return db().ticketEvent.findMany({
      where: {
        occurredAt: { gte: from, lt: to },
        roomId: { in: roomIds },
        eventType: { in: ["called", "started", "finished", "absent", "cancelled"] },
        // Com filtro de serviço, só eventos de senhas desse serviço.
        ...(serviceId ? { ticket: { serviceId } } : {}),
      },
      select: { ticketId: true, eventType: true, occurredAt: true, roomId: true, operatorId: true },
    });
  }
}
