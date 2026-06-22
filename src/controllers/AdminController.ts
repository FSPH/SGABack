import { Context } from "hono";
import { db } from "../lib/prisma.ts";
import { UnitModel } from "../models/Unit.ts";
import { ServiceModel } from "../models/Service.ts";
import { TicketModel } from "../models/Ticket.ts";
import { TotemModel } from "../models/Totem.ts";
import { broadcastUpdate, isOperatorConnected } from "../lib/websocket.ts";
import { getBusinessDayStart } from "../lib/dateUtils.ts";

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

  // --- Stats ---
  static async getStats(c: Context) {
    try {
      const prisma = db();
      const from = c.req.query("from");
      const to = c.req.query("to");
      const unitId = c.req.query("unitId") ? Number(c.req.query("unitId")) : undefined;

      let startDate = getBusinessDayStart();
      let endDate = new Date();

      if (from) startDate = new Date(from);
      if (to) endDate = new Date(to);

      const baseFilter: any = { createdAt: { gte: startDate, lte: endDate } };
      if (unitId) baseFilter.unitId = unitId;

      const [totalTickets, waiting, inService, finishedToday, lostToday] = await Promise.all([
        prisma.ticket.count({ where: baseFilter }),
        prisma.ticket.count({
          where: {
            ...baseFilter,
            status: { in: ["waiting", "called", "paused", "in_service"] }
          }
        }),
        prisma.ticket.count({
          where: {
            ...baseFilter,
            status: "in_service"
          }
        }),
        prisma.ticket.count({
          where: {
            ...baseFilter,
            status: "finished"
          },
        }),
        prisma.ticket.count({
          where: {
            ...baseFilter,
            status: { in: ["perdido", "perdida"] }
          },
        }),
      ]);

      const avgResult = await prisma.$queryRawUnsafe<{ avg_minutes: number }[]>(`
        SELECT AVG((EXTRACT(EPOCH FROM called_at - "createdAt") / 60)) as avg_minutes
        FROM "tickets"
        WHERE called_at IS NOT NULL 
        AND "createdAt" >= $1 AND "createdAt" <= $2
        ${unitId ? 'AND unit_id = $3' : ''}
      `, startDate, endDate, ...(unitId ? [unitId] : []));

      const avgServiceResult = await prisma.$queryRawUnsafe<{ avg_minutes: number }[]>(`
        SELECT AVG((EXTRACT(EPOCH FROM finished_at - started_at) / 60)) as avg_minutes
        FROM "tickets"
        WHERE finished_at IS NOT NULL AND started_at IS NOT NULL 
        AND "createdAt" >= $1 AND "createdAt" <= $2
        ${unitId ? 'AND unit_id = $3' : ''}
      `, startDate, endDate, ...(unitId ? [unitId] : []));

      return c.json({
        total_tickets: totalTickets,
        waiting,
        in_service: inService,
        finished_today: finishedToday,
        lost_today: lostToday,
        avg_wait_time: avgResult[0]?.avg_minutes || 0,
        avg_service_time: avgServiceResult[0]?.avg_minutes || 0,
      });
    } catch (error: any) {
      return c.json({ error: error.message }, 500);
    }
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
    const rooms = await db().room.findMany({
      orderBy: { name: "asc" },
      include: {
        serviceRooms: {
          include: { service: true }
        }
      }
    });
    return c.json(rooms.map(r => ({
      ...r,
      is_active: r.isActive ? 1 : 0,
      can_finalize: (r as any).canFinalize ? 1 : 0,
      unit_id: r.unitId,
      room_type: r.roomType,
      max_capacity: r.maxCapacity,
      services: r.serviceRooms ? r.serviceRooms.map((sr: any) => ({
        id: sr.service.id,
        name: sr.service.name,
        prefix: sr.service.prefix,
        color: sr.service.color,
        unit_id: sr.service.unitId,
        is_active: sr.service.isActive ? 1 : 0,
        operator_id: r.operatorId,
        is_occupied: (r.operatorId && isOperatorConnected(r.operatorId)) ? 1 : 0,
      })) : []
    })));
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

  // --- Performance ---
  static async getPerformance(c: Context) {
    const prisma = db();
    const from = c.req.query("from");
    const to = c.req.query("to");
    const unitId = c.req.query("unitId") ? Number(c.req.query("unitId")) : undefined;

    const now = new Date();
    let startDate = new Date(now);
    startDate.setDate(startDate.getDate() - 7);
    let endDate = new Date(now);

    if (from) startDate = new Date(from);
    if (to) endDate = new Date(to);

    const diffDays = Math.ceil((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24));
    let groupBy = diffDays > 60 ? 'month' : 'day';

    const results = await prisma.$queryRawUnsafe<any[]>(`
      SELECT 
        DATE_TRUNC('${groupBy}', "createdAt") as period,
        COUNT(*) as total,
        COUNT(CASE WHEN status = 'finished' THEN 1 END) as finished,
        COUNT(CASE WHEN status IN ('perdida', 'perdido') THEN 1 END) as lost
      FROM "tickets"
      WHERE "createdAt" >= $1 AND "createdAt" <= $2
      ${unitId ? 'AND unit_id = $3' : ''}
      GROUP BY period
      ORDER BY period ASC
    `, startDate, endDate, ...(unitId ? [unitId] : []));

    return c.json(results.map(r => ({
      label: r.period.toLocaleDateString('pt-BR', { timeZone: 'UTC' }),
      total: Number(r.total),
      finished: Number(r.finished),
      lost: Number(r.lost)
    })));
  }
}
