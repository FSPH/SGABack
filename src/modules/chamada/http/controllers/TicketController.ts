import { Context } from "hono";
import { TicketModel } from "../../infra/Ticket";
import { createTicket, TicketServiceNotFoundError } from "../../application/TicketService.ts";
import { parsePublicTicketRequest, PublicTicketRequestError } from "../../application/PublicTicketRequest.ts";
import { loadPriorityCatalog } from "../../domain/priorityInfo.ts";
import { buildQueueView } from "../../domain/ticketQueueView.ts";
import { getStartOfToday } from "../../domain/dateUtils";
import { db } from "../../../../platform/db/prisma.ts";
import { toPublicCreatedTicketDto } from "../publicDto.ts";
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
      const startOfDay = getStartOfToday();
      const catalog = await loadPriorityCatalog();
      const levelOf = (e: { priorityType: string | null }) => catalog.get(e.priorityType ?? "")?.level ?? 1;
      const prisma = db();
      const waitingToday = ticket.status === "waiting"
        ? await prisma.ticket.findMany({
            where: { status: "waiting", unitId: ticket.unitId, createdAt: { gte: startOfDay } },
            select: { id: true, ticketNumber: true, isPriority: true, priorityType: true, createdAt: true, serviceId: true, workflowId: true, currentStep: true },
            orderBy: { createdAt: "asc" }, take: 500,
          })
        : [];
      // A fila que me interessa é a do mesmo serviço e da mesma etapa; o total é da unidade.
      const waitingEntries = waitingToday.filter((t) => t.serviceId === ticket.serviceId && t.workflowId === ticket.workflowId && t.currentStep === ticket.currentStep);
      const waitingTotal = ticket.status === "waiting" || ticket.status === "called" || ticket.status === "in_service"
        ? await prisma.ticket.count({ where: { status: "waiting", unitId: ticket.unitId, createdAt: { gte: startOfDay } } })
        : 0;
      const current = await prisma.ticket.findFirst({
        where: { status: "called", unitId: ticket.unitId, calledAt: { not: null }, createdAt: { gte: startOfDay } },
        orderBy: { calledAt: "desc" }, include: { room: { select: { name: true } } },
      });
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
        unit_name: ticket.unit?.name ?? null,
        priority_name: ticket.isPriority && ticket.priorityType ? catalog.get(ticket.priorityType)?.name ?? ticket.priorityType : null,
        // Fila pública (só números de senha): posição aproximada, quem está sendo chamado e quantos aguardam na unidade.
        queue: {
          ...buildQueueView(ticket.id, waitingEntries, levelOf),
          waiting_total: waitingTotal,
          current: current ? { ticket_number: current.ticketNumber, room_name: current.room?.name ?? null } : null,
        },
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

      return c.json({ ticket: toPublicCreatedTicketDto(ticket) });
    } catch (error: any) {
      if (error instanceof PublicTicketRequestError) return c.json({ error: error.message }, error.status);
      if (error instanceof TicketServiceNotFoundError) return c.json({ error: "Service not found" }, 404);
      console.error(`[TicketController] falha ao criar senha: ${safeErrorCode(error)}`);
      return c.json({ error: "Erro interno ao criar a senha" }, 500);
    }
  }
}
