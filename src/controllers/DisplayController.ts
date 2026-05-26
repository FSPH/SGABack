import { Context } from "hono";
import { db } from "../lib/prisma";
import { getStartOfToday } from "../lib/dateUtils";

export class DisplayController {
  static async getDisplayData(c: Context) {
    try {
      const panelParam = c.req.param("panelId");
      const panelId = panelParam ? parseInt(panelParam) : null;
      const prisma = db();

      let settings: any = null;
      if (panelId && !isNaN(panelId)) {
        settings = await prisma.displaySettings.findUnique({
          where: { id: panelId },
          include: { service: true }
        });
      }

      const startOfDay = getStartOfToday();

      // Current call (most recently called ticket)
      const currentCall = await prisma.ticket.findFirst({
        where: { 
          status: "called",
          createdAt: { gte: startOfDay },
          ...(settings?.serviceId ? { serviceId: settings.serviceId } : {})
        },
        orderBy: { calledAt: "desc" },
        include: { service: true, room: true }
      });

      // Last 5 calls
      const lastCalls = await prisma.ticket.findMany({
        where: { 
          status: { in: ["called", "finished", "in_service"] },
          createdAt: { gte: startOfDay },
          ...(currentCall ? { id: { not: currentCall.id } } : {}),
          ...(settings?.serviceId ? { serviceId: settings.serviceId } : {})
        },
        orderBy: { calledAt: "desc" },
        take: 5,
        include: { service: true, room: true }
      });

      // Next 5 waiting
      const nextCalls = await prisma.ticket.findMany({
        where: { 
          status: "waiting",
          createdAt: { gte: startOfDay },
          ...(settings?.serviceId ? { serviceId: settings.serviceId } : {})
        },
        orderBy: { createdAt: "asc" },
        take: 5,
        include: { service: true }
      });

      // Map to snake_case for frontend
      const mapTicket = (t: any) => ({
        ...t,
        ticket_number: t.ticketNumber,
        service_name: t.service?.name,
        room_name: t.room?.name,
        room_type: t.room?.roomType,
        is_priority: t.isPriority ? 1 : 0,
        called_at: t.calledAt?.toISOString(),
        color: t.service?.color,
        customer_name: t.customerName
      });

      return c.json({
        currentCall: currentCall ? mapTicket(currentCall) : null,
        lastCalls: lastCalls.map(mapTicket),
        nextCalls: nextCalls.map(mapTicket),
        media: {
          type: settings?.mediaType || 'youtube',
          url: settings?.mediaUrl || 'https://www.youtube.com/embed/jfKfPfyJRdk?autoplay=1&mute=1&loop=1&playlist=jfKfPfyJRdk&controls=0&modestbranding=1'
        }
      });
    } catch (err: any) {
      console.error("Display Controller Error:", err);
      return c.json({ error: err.message }, 500);
    }
  }
}
