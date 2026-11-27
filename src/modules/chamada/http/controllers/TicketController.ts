import { Context } from "hono";
import { TicketModel } from "../../infra/Ticket";
import { createTicket, TicketServiceNotFoundError } from "../../application/TicketService.ts";
import { parsePublicTicketRequest, PublicTicketRequestError } from "../../application/PublicTicketRequest.ts";
import { safeErrorCode } from "../../../../platform/http/logRedact.ts";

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
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: "Parâmetro id inválido" }, 400);
    try {
      const ticket = await TicketModel.findById(id);
      if (!ticket) return c.json({ error: "Ticket not found" }, 404);
      // Rota pública: só o que a tela de acompanhamento usa (sem notes/operatorId/customerName).
      return c.json({
        id: ticket.id,
        ticketNumber: ticket.ticketNumber,
        ticket_number: ticket.ticketNumber,
        status: ticket.status,
        serviceId: ticket.serviceId,
        service_id: ticket.serviceId,
        isPriority: ticket.isPriority,
        is_priority: ticket.isPriority ? 1 : 0,
        priorityType: ticket.priorityType,
        priority_type: ticket.priorityType,
        createdAt: ticket.createdAt,
        calledAt: ticket.calledAt,
        service_name: ticket.service?.name,
        color: ticket.service?.color,
        room_name: ticket.room?.name,
      });
    } catch (error: any) {
      return c.json({ error: error.message }, 500);
    }
  }

  static async create(c: Context) {
    try {
      const body = await c.req.json().catch(() => null);
      const { ticket, afterCommit } = await createTicket(await parsePublicTicketRequest(body));
      await afterCommit();

      return c.json({
        ticket: {
          ...ticket,
          ticket_number: ticket.ticketNumber
        }
      });
    } catch (error: any) {
      if (error instanceof PublicTicketRequestError) return c.json({ error: error.message }, error.status);
      if (error instanceof TicketServiceNotFoundError) return c.json({ error: "Service not found" }, 404);
      console.error(`[TicketController] falha ao criar senha: ${safeErrorCode(error)}`);
      return c.json({ error: "Erro interno ao criar a senha" }, 500);
    }
  }
}
