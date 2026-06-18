import { Context } from "hono";
import { db } from "../lib/prisma.ts";
import { TicketModel } from "../models/Ticket.ts";
import { WorkflowModel } from "../models/Workflow.ts";
import { RoomModel } from "../models/Room.ts";
import { calculateWaitingTime, getNextTicket } from "../lib/utils.ts";
import { broadcastUpdate } from "../lib/websocket.ts";
import { getStartOfToday } from "../lib/dateUtils.ts";

export class OperatorController {
  static async getState(c: Context) {
    const prisma = db();
    const roomId = Number(c.req.query("room_id"));

    if (!roomId) return c.json({ error: "Missing room_id" }, 400);

    const startOfDay = getStartOfToday();

    const [activeTickets, history, workflowSteps] = await Promise.all([
      prisma.ticket.findMany({
        where: { 
          roomId, 
          status: { in: ["called", "in_service", "paused"] },
          createdAt: { gte: startOfDay }
        },
        orderBy: { updatedAt: "desc" },
        include: { service: true },
      }),
      prisma.ticket.findMany({
        where: { 
          roomId, 
          status: { in: ["finished", "absent", "unfit"] },
          createdAt: { gte: startOfDay }
        },
        orderBy: { updatedAt: "desc" },
        take: 10,
        include: { service: true },
      }),
      WorkflowModel.getRoomSteps(roomId),
    ]);

    const participations = await prisma.ticket.count({
      where: {
        createdAt: { gte: startOfDay },
        OR: [
          {
            roomId,
            status: { in: ["finished", "absent", "unfit"] },
            finishedAt: { gte: startOfDay }
          },
          ...workflowSteps.map(ws => ({
            workflowId: ws.workflowId,
            OR: [
              { currentStep: { gt: ws.stepOrder } },
              { workflowCompleted: true }
            ]
          }))
        ]
      }
    });

    const avgResult = await prisma.$queryRawUnsafe<{ avg_seconds: number }[]>(`
      SELECT AVG(EXTRACT(EPOCH FROM (finished_at - started_at))) as avg_seconds
      FROM "tickets"
      WHERE room_id = $1 
        AND status IN ('finished', 'unfit') 
        AND finished_at >= $2
        AND started_at IS NOT NULL
    `, roomId, startOfDay);

    const queueWhere: any = { 
      status: "waiting",
      createdAt: { gte: startOfDay }
    };
    
    if (workflowSteps.length > 0) {
      queueWhere.OR = workflowSteps.map((ws) => ({
        workflowId: ws.workflowId,
        currentStep: ws.stepOrder,
      }));
    }

    const queueTickets = await prisma.ticket.findMany({
      where: queueWhere,
      orderBy: [{ isPriority: "desc" }, { createdAt: "asc" }],
      include: { service: true },
      take: 200,
    });

    return c.json({
      currentTickets: activeTickets.map((t: any) => ({
        ...t,
        ticket_number: t.ticketNumber,
        service_name: t.service?.name,
        color: t.service?.color,
        is_priority: t.isPriority ? 1 : 0,
        waiting_time: calculateWaitingTime(t.createdAt),
        customer_name: t.customerName,
        started_at: t.startedAt ? t.startedAt.toISOString() : null,
        paused_at: t.pausedAt ? t.pausedAt.toISOString() : null,
      })),
      queue: queueTickets.map((t: any) => ({
        ...t,
        ticket_number: t.ticketNumber,
        service_name: t.service?.name,
        color: t.service?.color,
        is_priority: t.isPriority ? 1 : 0,
        waiting_time: calculateWaitingTime(t.createdAt),
        customer_name: t.customerName,
      })),
      history: history.map((t: any) => ({
        ...t,
        ticket_number: t.ticketNumber,
        service_name: t.service?.name,
        customer_name: t.customerName,
      })),
      stats: {
        total: participations || 0,
        avgTime: Math.floor(avgResult[0]?.avg_seconds || 0)
      }
    });
  }

  static async callNext(c: Context) {
    const prisma = db();
    const { room_id } = await c.req.json();
    const roomId = Number(room_id);

    const room = await RoomModel.findById(roomId);
    const maxCapacity = room?.maxCapacity ?? 1;

    const startOfDay = getStartOfToday();

    const activeCount = await prisma.ticket.count({
      where: { 
        roomId, 
        status: { in: ["called", "in_service", "paused"] },
        createdAt: { gte: startOfDay }
      },
    });

    if (activeCount >= maxCapacity) return c.json({ error: "Room capacity reached" }, 400);

    const workflowSteps = await WorkflowModel.getRoomSteps(roomId);

    const workflowFilter: any = {};
    if (workflowSteps.length > 0) {
      workflowFilter.OR = workflowSteps.map((ws) => ({
        workflowId: ws.workflowId,
        currentStep: ws.stepOrder,
      }));
    }

    const waitingTickets = await prisma.ticket.findMany({
      where: { 
        status: "waiting", 
        createdAt: { gte: startOfDay },
        ...workflowFilter 
      },
      include: { service: true },
      orderBy: { createdAt: "asc" },
      take: 100,
    });

    const nextTicket = getNextTicket(waitingTickets);
    if (!nextTicket) return c.json({ error: "No tickets in queue" }, 404);

    const updatedTicket = await prisma.ticket.update({
      where: { id: nextTicket.id },
      data: { status: "called", calledAt: new Date(), roomId },
      include: { service: true, room: true },
    });

    const formatted = {
      ...updatedTicket,
      ticket_number: updatedTicket.ticketNumber,
      service_name: updatedTicket.service?.name,
      color: updatedTicket.service?.color,
      room_name: updatedTicket.room?.name,
      is_priority: updatedTicket.isPriority ? 1 : 0,
      waiting_time: calculateWaitingTime(updatedTicket.createdAt),
      customer_name: updatedTicket.customerName,
    };

    await broadcastUpdate(null, { type: "ticket_called", ticket: formatted });
    return c.json({ ticket: formatted });
  }

  static async finishService(c: Context) {
    const prisma = db();
    const id = Number(c.req.param("id"));
    const { notes, unfit } = await c.req.json();

    const ticket = await TicketModel.findById(id);
    if (!ticket) return c.json({ error: "Ticket not found" }, 404);

    let newStatus = "finished";
    let workflowCompleted = false;
    let nextStep = ticket.currentStep ?? 1;

    const room = ticket.roomId ? await RoomModel.findById(ticket.roomId) : null;
    const canFinalizeRoom = (room as any)?.canFinalize ?? false;

    if (unfit && canFinalizeRoom) {
      // Status dedicado para paciente inapto — aparece separado no histórico
      newStatus = "unfit";
      workflowCompleted = true;
    } else if (ticket.workflowId) {
      const maxStep = await WorkflowModel.getMaxStep(ticket.workflowId);
      const current = ticket.currentStep ?? 1;

      if (current < maxStep) {
        newStatus = "waiting";
        nextStep = current + 1;
      } else {
        workflowCompleted = true;
      }
    }

    const notesToSave = unfit && canFinalizeRoom
      ? `${notes || ""}\n[ATENDIMENTO FINALIZADO - PACIENTE INAPTO]`.trim()
      : (notes ?? null);

    await TicketModel.updateStatus(id, newStatus, {
      finishedAt: ["finished", "unfit"].includes(newStatus) ? new Date() : null,
      notes: notesToSave,
      currentStep: nextStep,
      workflowCompleted,
    });

    await broadcastUpdate(null, {
      type: ["finished", "unfit"].includes(newStatus) ? "ticket_finished" : "ticket_next_step",
      ticket_id: id,
    });

    return c.json({ 
      success: true, 
      next_step: newStatus === "waiting", 
      workflow_completed: workflowCompleted 
    });
  }

  static async callTicket(c: Context) {
    const prisma = db();
    const id = Number(c.req.param("id"));
    const { room_id } = await c.req.json();
    const roomId = Number(room_id);

    const room = await RoomModel.findById(roomId);
    const startOfDay = getStartOfToday();

    const activeCount = await prisma.ticket.count({
      where: { 
        roomId, 
        status: { in: ["called", "in_service", "paused"] },
        createdAt: { gte: startOfDay }
      },
    });

    if (activeCount >= (room?.maxCapacity ?? 1)) return c.json({ error: "Room capacity reached" }, 400);

    const existing = await TicketModel.findById(id);
    if (!existing || !["waiting", "absent"].includes(existing.status)) {
      return c.json({ error: "Ticket not found or not in waiting status" }, 404);
    }

    const existingCalledRooms = (existing as any).calledRooms || "";
    const roomsList = existingCalledRooms.split(",").filter(Boolean);
    if (!roomsList.includes(String(roomId))) {
      roomsList.push(String(roomId));
    }
    const newCalledRooms = roomsList.join(",");

    const updated = await prisma.ticket.update({
      where: { id },
      data: { status: "called", calledAt: new Date(), roomId, calledRooms: newCalledRooms },
      include: { service: true, room: true },
    }) as any;

    const formatted = {
      ...updated,
      ticket_number: updated.ticketNumber,
      service_name: updated.service?.name,
      color: updated.service?.color,
      room_name: updated.room?.name,
      is_priority: updated.isPriority ? 1 : 0,
      waiting_time: calculateWaitingTime(updated.createdAt),
      customer_name: updated.customerName,
    };

    await broadcastUpdate(null, { type: "ticket_called", ticket: formatted });
    return c.json({ success: true, ticket: formatted });
  }

  static async recallTicket(c: Context) {
    const id = Number(c.req.param("id"));

    // Verifica se o ticket existe e está em status que permite rechamada
    const existing = await db().ticket.findUnique({ where: { id } });
    if (!existing) return c.json({ error: "Ticket not found" }, 404);
    if (!["called", "absent"].includes(existing.status)) {
      return c.json({ error: "Ticket cannot be recalled in current status" }, 400);
    }

    const ticket = await db().ticket.update({
      where: { id },
      // status volta para "called" para reaparecer no currentTickets do operador
      data: { status: "called", calledAt: new Date() },
      include: { service: true, room: true },
    });

    const formatted = {
      ...ticket,
      ticket_number: ticket.ticketNumber,
      service_name: ticket.service?.name,
      color: ticket.service?.color,
      room_name: ticket.room?.name,
      is_priority: ticket.isPriority ? 1 : 0,
      waiting_time: calculateWaitingTime(ticket.createdAt),
      customer_name: ticket.customerName,
    };

    await broadcastUpdate(null, { type: "ticket_called", ticket: formatted });
    return c.json({ success: true });
  }

  static async startService(c: Context) {
    const id = Number(c.req.param("id"));
    await TicketModel.updateStatus(id, "in_service", { startedAt: new Date() });
    await broadcastUpdate(null, { type: "ticket_started", ticket_id: id });
    return c.json({ success: true });
  }

  static async pauseService(c: Context) {
    const id = Number(c.req.param("id"));
    await TicketModel.updateStatus(id, "paused", { pausedAt: new Date() });
    return c.json({ success: true });
  }

  static async resumeService(c: Context) {
    const id = Number(c.req.param("id"));
    const { reason } = await c.req.json();
    const prisma = db();
    
    const ticket = await TicketModel.findById(id);
    if (!ticket) return c.json({ error: "Ticket not found" }, 404);

    const timestamp = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    const pauseLog = `\n[PAUSA às ${timestamp}]: ${reason || 'Retomada'}`;
    const newNotes = (ticket.notes || "") + pauseLog;

    if (ticket.startedAt && ticket.pausedAt) {
      const pauseDuration = new Date().getTime() - new Date(ticket.pausedAt).getTime();
      const newStartedAt = new Date(new Date(ticket.startedAt).getTime() + pauseDuration);
      
      await TicketModel.updateStatus(id, "in_service", { 
        startedAt: newStartedAt, 
        pausedAt: null,
        notes: newNotes
      });
    } else {
      await TicketModel.updateStatus(id, "in_service", { 
        pausedAt: null,
        notes: newNotes
      });
    }
    
    await broadcastUpdate(null, { type: "ticket_started", ticket_id: id });
    return c.json({ success: true, notes: newNotes });
  }

  static async markAbsent(c: Context) {
    const id = Number(c.req.param("id"));
    await TicketModel.updateStatus(id, "absent");
    await broadcastUpdate(null, { type: "ticket_started", ticket_id: id });
    return c.json({ success: true });
  }

  static async forwardTicket(c: Context) {
    const id = Number(c.req.param("id"));
    const { notes } = await c.req.json();

    const ticket = await TicketModel.findById(id);
    const nextStep = ticket?.workflowId ? (ticket.currentStep ?? 1) + 1 : (ticket?.currentStep ?? 1);

    await TicketModel.updateStatus(id, "waiting", { 
      finishedAt: new Date(), 
      notes: notes ?? null, 
      currentStep: nextStep 
    });

    await broadcastUpdate(null, { type: "ticket_next_step", ticket_id: id });
    return c.json({ success: true });
  }
}
