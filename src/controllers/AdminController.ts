import { Context } from "hono";
import { db } from "../lib/prisma.ts";
import { UnitModel } from "../models/Unit.ts";
import { ServiceModel } from "../models/Service.ts";
import { TicketModel } from "../models/Ticket.ts";
import { TotemModel } from "../models/Totem.ts";
import { broadcastUpdate } from "../lib/websocket.ts";
import { getBusinessDayStart, getStartOfToday } from "../lib/dateUtils.ts";
import { RoomModel } from "../models/Room.ts";

export class AdminController {
  // --- Units ---
  static async listUnits(c: Context) {
    const units = await UnitModel.findAll();
    return c.json(units.map(u => ({
      ...u,
      is_active: u.isActive ? 1 : 0,
      logo_url: u.logoUrl
    })));
  }

  // --- Services ---
  static async listServices(c: Context) {
    const services = await ServiceModel.findAll();
    return c.json(services.map(s => ({
      ...s,
      is_active: s.isActive ? 1 : 0,
      unit_id: s.unitId,
      sla_minutes: s.slaMinutes,
      priority_criteria: s.priorityCriteria,
      allow_normal: s.allowNormal
    })));
  }

  // --- Ticket History ---
  static async getTickets(c: Context) {
    const prisma = db();

    // Auto cleanup logic moved to Model
    await TicketModel.markOldAsLost();

    const page = Number(c.req.query("page") || 1);
    const limit = Number(c.req.query("limit") || 20);
    const search = c.req.query("search") || "";
    const unitId = c.req.query("unitId") ? Number(c.req.query("unitId")) : undefined;
    const from = c.req.query("from");
    const to = c.req.query("to");

    const skip = (page - 1) * limit;

    const where: any = {
      OR: [
        { ticketNumber: { contains: search, mode: "insensitive" } },
        { service: { name: { contains: search, mode: "insensitive" } } },
      ],
    };

    if (unitId) where.unitId = unitId;
    if (from || to) {
      where.createdAt = {};
      if (from) where.createdAt.gte = new Date(from);
      if (to) where.createdAt.lte = new Date(to);
    }

    const [tickets, total] = await Promise.all([
      prisma.ticket.findMany({
        where,
        include: { service: true, unit: true, room: true },
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
      }),
      prisma.ticket.count({ where }),
    ]);

    return c.json({
      tickets: tickets.map(t => ({
        // Identificação
        id: t.id,
        ticket_number: t.ticketNumber,
        status: t.status,

        // Referências
        service_id: t.serviceId,
        unit_id: t.unitId,
        room_id: t.roomId,
        operator_id: t.operatorId,
        workflow_id: t.workflowId,
        current_step: t.currentStep,
        workflow_completed: t.workflowCompleted,

        // Prioridade
        is_priority: t.isPriority ? 1 : 0,
        priority_type: t.priorityType,

        // Dados do cliente
        customer_name: t.customerName ?? null,

        // Timestamps — explícitos como ISO strings
        created_at: t.createdAt ? t.createdAt.toISOString() : null,
        updated_at: t.updatedAt ? t.updatedAt.toISOString() : null,
        called_at: t.calledAt ? t.calledAt.toISOString() : null,
        started_at: t.startedAt ? t.startedAt.toISOString() : null,
        paused_at: t.pausedAt ? t.pausedAt.toISOString() : null,
        finished_at: t.finishedAt ? t.finishedAt.toISOString() : null,

        // Campos calculados das relações
        service_name: t.service?.name ?? "Serviço removido",
        color: t.service?.color ?? null,
        unit_name: t.unit?.name ?? "Unidade removida",
        room_name: t.room?.name ?? null,
        room_type: t.room?.roomType ?? null,

        // Observações
        notes: t.notes ?? null,
        rating: t.rating ?? null,
      })),
      total,
      pages: Math.ceil(total / limit),
    });
  }

  // --- Rooms ---
  static async listRooms(c: Context) {
    const startOfDay = getStartOfToday();
    const rooms = await db().room.findMany({
      orderBy: { name: "asc" },
      include: {
        serviceRooms: {
          include: { service: true }
        },
        tickets: {
          where: {
            status: { in: ["called", "in_service"] },
            createdAt: { gte: startOfDay }
          },
          include: { service: true }
        },
        occupancies: {
          orderBy: { claimedAt: "asc" }
        }
      }
    });

    const result = await Promise.all(rooms.map(async (r) => {
      const formatted = await RoomModel.formatWithOccupants(r);
      const activeTicket = r.tickets && r.tickets.length > 0 ? r.tickets[0] : null;
      return {
        ...formatted,
        active_ticket: activeTicket ? {
          status: activeTicket.status,
          service_name: activeTicket.service?.name,
          ticket_number: activeTicket.ticketNumber
        } : null,
        services: r.serviceRooms ? r.serviceRooms.map((sr: any) => ({
          id: sr.service.id,
          name: sr.service.name,
          prefix: sr.service.prefix,
          color: sr.service.color,
          unit_id: sr.service.unitId,
          is_active: sr.service.isActive ? 1 : 0
        })) : []
      };
    }));

    return c.json(result);
  }

  static async releaseOccupant(c: Context) {
    const id = Number(c.req.param("id"));
    const body = await c.req.json().catch(() => ({}));
    const operatorId = body.operator_id != null ? Number(body.operator_id) : undefined;

    const room = await RoomModel.findById(id);
    if (!room) return c.json({ error: "Sala não encontrada" }, 404);

    await RoomModel.forceRelease(id, operatorId);
    const occupants = await RoomModel.listOccupants(id);

    await broadcastUpdate(null, {
      type: "room_released",
      room_id: id,
      operator_id: operatorId ?? null,
      forced: true,
      occupants,
    });
    await broadcastUpdate(null, { type: "rooms_updated" });

    return c.json({ success: true, occupants });
  }

  // --- Totems ---
  static async listTotems(c: Context) {
    const unitId = c.req.query("unitId") ? Number(c.req.query("unitId")) : undefined;
    const totems = await TotemModel.findAll(unitId);
    return c.json(totems.map((t: any) => ({
      ...t,
      unit_id: t.unitId,
      is_active: t.isActive ? 1 : 0,
      services: t.totemServices ? t.totemServices.map((ts: any) => ts.serviceId) : []
    })));
  }


}
