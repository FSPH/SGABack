import { Context } from "hono";
import { TicketModel } from "../models/Ticket.ts";
import { db } from "../lib/prisma.ts";
import { broadcastUpdate } from "../lib/websocket.ts";

export class TicketController {
  static async getWaiting(c: Context) {
    try {
      const tickets = await TicketModel.findWaitingToday();
      return c.json(
        tickets.map((t: any) => ({
          ...t,
          ticket_number: t.ticketNumber,
          service_name: t.service?.name,
          prefix: t.service?.prefix,
          color: t.service?.color,
        }))
      );
    } catch (error: any) {
      return c.json({ error: error.message }, 500);
    }
  }

  static async getById(c: Context) {
    const id = Number(c.req.param("id"));
    try {
      const ticket = await TicketModel.findById(id);
      if (!ticket) return c.json({ error: "Ticket not found" }, 404);
      return c.json({ 
        ...ticket, 
        ticket_number: ticket.ticketNumber,
        service_name: ticket.service?.name, 
        color: ticket.service?.color 
      });
    } catch (error: any) {
      return c.json({ error: error.message }, 500);
    }
  }

  static async create(c: Context) {
    try {
      const body = await c.req.json();
      const prisma = db();

      const service = await prisma.service.findUnique({
        where: { id: Number(body.service_id) },
        select: { prefix: true },
      });
      
      if (!service) return c.json({ error: "Service not found" }, 404);

      const workflow = await prisma.workflow.findFirst({
        where: { serviceId: Number(body.service_id), isActive: true },
        select: { id: true },
      });

      const count = await TicketModel.countByServiceToday(Number(body.service_id));
      const suffix = body.is_priority ? "P" : "";
      const ticketNumber = `${service.prefix}${String(count + 1).padStart(3, "0")}${suffix}`;

      const ticket = await TicketModel.create({
        ticketNumber,
        serviceId: Number(body.service_id),
        unitId: Number(body.unit_id),
        isPriority: !!body.is_priority,
        priorityType: body.priority_type ?? null,
        status: "waiting",
        workflowId: workflow?.id ?? null,
        currentStep: workflow ? 1 : null,
        totemId: body.totem_id ? Number(body.totem_id) : null,
        customerName: body.customer_name ?? null,
      });

      await broadcastUpdate(null, { type: "ticket_created", ticket });
      
      return c.json({ 
        ticket: {
          ...ticket,
          ticket_number: ticket.ticketNumber
        } 
      });
    } catch (error: any) {
      return c.json({ error: error.message }, 500);
    }
  }
}
