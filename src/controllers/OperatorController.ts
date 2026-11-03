import { Context } from "hono";
import { db } from "../lib/prisma.ts";
import { TicketModel } from "../models/Ticket.ts";
import { WorkflowModel } from "../models/Workflow.ts";
import { RoomModel, type ClaimResult } from "../models/Room.ts";
import { OperatorDirectoryModel } from "../models/OperatorDirectory.ts";
import { calculateWaitingTime, getNextTicket, getOperatorId } from "../lib/utils.ts";
import { broadcastUpdate } from "../lib/websocket.ts";
import { RoomEvents } from "../services/RoomEvents.ts";
import { SettingsService } from "../services/SettingsService.ts";
import { getTombstone } from "../services/OccupancyTombstones.ts";
import { getStartOfToday } from "../lib/dateUtils.ts";
import { TicketEventRecorder } from "../services/TicketEventRecorder.ts";

/** Busca o nome do operador pelo ID para registrar nas observações. */
async function getOperatorName(operatorId: number): Promise<string> {
  try {
    // A tabela de usuários está no barramento externo, então usamos o ID como fallback legível
    return `Operador #${operatorId}`;
  } catch {
    return `Operador #${operatorId}`;
  }
}

/** Constrói uma entrada de observação com cabeçalho de autoria. */
function buildNoteEntry(operatorLabel: string, newNote: string): string {
  const timestamp = new Date().toLocaleString('pt-BR', {
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit'
  });
  return `[${timestamp} — ${operatorLabel}]\n${newNote.trim()}`;
}

/**
 * Qualquer operador ocupando a sala do ticket pode agir nele. Ticket sem sala (nunca chamado)
 * não pode ser operado: não há ocupação a validar (fail-closed).
 */
async function assertRoomOccupant(
  ticket: { roomId: number | null },
  operatorId: number,
  errorMessage = "Você precisa estar na sala deste atendimento para realizar esta ação"
): Promise<string | null> {
  if (!ticket.roomId) return errorMessage;
  const isOccupant = await RoomModel.isOccupant(ticket.roomId, operatorId);
  return isOccupant ? null : errorMessage;
}

const NOT_IDENTIFIED = "Operador não identificado.";
const OPERATOR_NAME_MAX = 120;

/**
 * Nome do operador: SEMPRE o do usuário autenticado (barramento) quando existir; o `operator_name`
 * do corpo (máx. 120 chars) é só fallback quando o servidor não tem nome.
 */
function resolveOperatorName(c: Context, bodyName: unknown): string | undefined {
  return firstName([authenticatedOperatorName(c), bodyName]);
}

/** Nome vindo só do usuário autenticado (barramento): a única fonte aceita para o diretório persistente. */
function authenticatedOperatorName(c: Context): string | undefined {
  const user = c.get("user") as any;
  return firstName([user?.fullname, user?.displayName, user?.name]);
}

function firstName(candidates: unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim().slice(0, OPERATOR_NAME_MAX);
    }
  }
  return undefined;
}

/** Converte falha de `RoomModel.claim` na resposta HTTP correspondente. */
/** Serviços vinculados à sala. Sala sem serviços não atende (nem lista) nenhuma senha. */
async function getRoomServiceIds(roomId: number): Promise<number[]> {
  const links = await db().serviceRoom.findMany({ where: { roomId }, select: { serviceId: true } });
  return links.map((l: { serviceId: number }) => l.serviceId);
}

function claimErrorResponse(c: Context, result: Exclude<ClaimResult, { status: "ok" }>) {
  if (result.status === "not_found") {
    return c.json({ error: "Sala não encontrada", code: "ROOM_NOT_FOUND" }, 404);
  }
  if (result.status === "inactive") {
    return c.json({ error: "Essa sala está inativa", code: "ROOM_INACTIVE" }, 409);
  }
  return c.json({ error: "Essa sala já está com o número máximo de operadores", code: "ROOM_FULL" }, 409);
}

/** Chamar senha exige ocupação válida da sala (nunca ocupa implicitamente). */
async function requireOccupancy(c: Context, roomId: number, operatorId: number) {
  const deny = await assertRoomOccupant({ roomId }, operatorId, "Você precisa ocupar a sala para chamar senhas");
  if (!deny) return null;
  return c.json({ error: deny, code: "NOT_OCCUPANT" }, 409);
}

export class OperatorController {
  static async claimRoom(c: Context) {
    const id = Number(c.req.param("id"));
    const body = await c.req.json().catch(() => ({}));
    const operatorId = getOperatorId(c);

    if (!operatorId) {
      return c.json({ error: NOT_IDENTIFIED }, 401);
    }
    const operatorName = resolveOperatorName(c, body?.operator_name);

    const claimed = await RoomModel.claim(id, operatorId, operatorName);
    if (claimed.status !== "ok") return claimErrorResponse(c, claimed);
    // Best-effort (nunca lança): alimenta o nome do operador para o ranking do analytics.
    // Só o nome autenticado é persistido (o operator_name do corpo é controlado pelo cliente).
    await OperatorDirectoryModel.remember(operatorId, authenticatedOperatorName(c));

    console.log(`[claimRoom] room=${id} operatorId=${operatorId}`);
    await RoomEvents.claimed(id, operatorId);
    await RoomEvents.roomsUpdated();
    const formatted = await RoomModel.formatWithOccupants(claimed.room);
    return c.json({ success: true, room: formatted });
  }

  /** Idempotente: sempre 200; `was_occupant` indica se havia vaga a liberar. */
  static async releaseRoom(c: Context) {
    const id = Number(c.req.param("id"));
    const operatorId = getOperatorId(c);

    if (!operatorId) {
      return c.json({ error: NOT_IDENTIFIED }, 401);
    }

    const wasOccupant = await RoomModel.release(id, operatorId);
    if (wasOccupant) {
      console.log(`[releaseRoom] room=${id} operatorId=${operatorId}`);
      await RoomEvents.released(id, operatorId, { forced: false });
      await RoomEvents.roomsUpdated();
    }
    return c.json({ success: true, was_occupant: wasOccupant });
  }

  /**
   * Heartbeat do operador na sala. Nunca ocupa vaga. `occupant: false` indica vaga perdida,
   * com o motivo em `reason`.
   */
  static async roomHeartbeat(c: Context) {
    const id = Number(c.req.param("id"));
    const body = await c.req.json().catch(() => ({}));
    const operatorId = getOperatorId(c);

    if (!operatorId) {
      return c.json({ error: NOT_IDENTIFIED }, 401);
    }

    const [settings, occupant] = await Promise.all([
      SettingsService.getAll(),
      RoomModel.touch(id, operatorId, { idle: body?.idle === true }),
    ]);

    let reason: "ok" | "released" | "expired" | "inactive" = "ok";
    if (!occupant) {
      const tombstone = getTombstone(id, operatorId);
      if (tombstone) {
        reason = tombstone.reason;
      } else {
        const room = await RoomModel.findById(id);
        reason = room && !room.isActive ? "inactive" : "expired";
      }
    }

    return c.json({
      success: true,
      occupant,
      reason,
      server_time: new Date().toISOString(),
      settings: {
        idle_timeout_s: settings.idle_timeout_s,
        idle_warning_s: settings.idle_warning_s,
        heartbeat_interval_s: settings.heartbeat_interval_s,
      },
    });
  }

  static async getState(c: Context) {
    const prisma = db();
    const roomId = Number(c.req.query("room_id"));

    if (!roomId) return c.json({ error: "Missing room_id" }, 400);

    // Identidade somente do contexto autenticado (query user_id é ignorado)
    const operatorId = getOperatorId(c);
    if (!operatorId) return c.json({ error: NOT_IDENTIFIED }, 401);

    const room = await RoomModel.findById(roomId);
    if (!room || !room.isActive) return c.json({ error: "Sala não encontrada" }, 404);

    const startOfDay = getStartOfToday();
    // pega passos do workflow primeiro
    const workflowSteps = await WorkflowModel.getRoomSteps(roomId);

    const [activeTickets] = await Promise.all([
      prisma.ticket.findMany({
        where: {
          roomId,
          status: { in: ["called", "in_service", "paused"] },
          createdAt: { gte: startOfDay }
        },
        orderBy: { updatedAt: "desc" },
        include: { service: true },
      })
    ]);


    // Histórico inclui:
    // 1) Tickets finalizados/ausentes/cancelados nesta sala hoje (qualquer operador, filtrado depois por operadorId)
    // 2) Tickets que passaram para próxima etapa (status=waiting) mas foram atendidos nesta sala (finishedAt indica que o operador concluiu sua parte)
    const historyWhere: any = Object.assign({
      roomId,
      OR: [
        { status: { in: ["finished", "absent", "cancelled", "unfit"] }, createdAt: { gte: startOfDay } },
        { finishedAt: { gte: startOfDay } },
        // Tickets que passaram de etapa (status=waiting) mas foram atendidos aqui hoje
        { status: "waiting", updatedAt: { gte: startOfDay }, finishedAt: null }
      ]
    }, operatorId ? { operatorId } : {});

    const history = await prisma.ticket.findMany({
      where: historyWhere,
      orderBy: { updatedAt: "desc" },
      take: 15,
      include: { service: true },
    });


    const participationsWhere: any = {
      createdAt: { gte: startOfDay },
      OR: [
        {
          roomId,
          status: { in: ["finished", "absent", "cancelled"] },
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
    };
    if (operatorId) participationsWhere.operatorId = operatorId;

    const participationsCount = await prisma.ticket.count({ where: participationsWhere });

    // tempo médio filtra por operador se informado
    const avgQueryBase = `
      SELECT AVG(EXTRACT(EPOCH FROM (finished_at - started_at))) as avg_seconds
      FROM "tickets"
      WHERE room_id = $1 
        AND status IN ('finished', 'unfit') 
        AND finished_at >= $2
        AND started_at IS NOT NULL
    `;
    const avgResult = operatorId
      ? await prisma.$queryRawUnsafe<{ avg_seconds: number }[]>(avgQueryBase + ` AND operator_id = $3`, roomId, startOfDay, operatorId)
      : await prisma.$queryRawUnsafe<{ avg_seconds: number }[]>(avgQueryBase, roomId, startOfDay);

    // Fila da sala = só senhas dos serviços vinculados a ela (sem vínculo => fila vazia)
    const roomServiceIds = await getRoomServiceIds(roomId);
    const queueWhere: any = {
      status: "waiting",
      createdAt: { gte: startOfDay },
      serviceId: { in: roomServiceIds },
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
      server_time: new Date().toISOString(),
      currentTickets: activeTickets.map((t: any) => ({
        ...t,
        ticket_number: t.ticketNumber,
        service_name: t.service?.name,
        color: t.service?.color,
        is_priority: t.isPriority ? 1 : 0,
        waiting_time: calculateWaitingTime(t.createdAt),
        customer_name: t.customerName,
        called_at: t.calledAt ? t.calledAt.toISOString() : null,
        started_at: t.startedAt ? t.startedAt.toISOString() : null,
        paused_at: t.pausedAt ? t.pausedAt.toISOString() : null,
      })),
      // Observações (dados de atendimento) não vão para a fila: só no ticket corrente/histórico
      queue: queueTickets.map(({ notes: _notes, ...t }: any) => ({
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
        // Garante que o status exibido no front é coerente: waiting após este operador = step_done
        _display_status: t.status === "waiting" ? "step_done" : t.status,
      })),
      stats: {
        total: participationsCount || 0,
        avgTime: Math.floor(avgResult[0]?.avg_seconds || 0)
      }
    });
  }

  static async callNext(c: Context) {
    const prisma = db();
    const { room_id } = await c.req.json().catch(() => ({}));
    const roomId = Number(room_id);
    const operatorId = getOperatorId(c);

    if (!operatorId) {
      return c.json({ error: NOT_IDENTIFIED }, 401);
    }

    const room = await RoomModel.findById(roomId);
    if (!room) return c.json({ error: "Room not found" }, 404);

    const notOccupant = await requireOccupancy(c, roomId, operatorId);
    if (notOccupant) return notOccupant;
    const maxCapacity = room.maxCapacity ?? 1;

    const startOfDay = getStartOfToday();

    const activeCount = await prisma.ticket.count({
      where: {
        roomId,
        operatorId,
        status: { in: ["called", "in_service"] },
        createdAt: { gte: startOfDay }
      },
    });

    if (activeCount >= maxCapacity) return c.json({ error: "Você já possui um atendimento em andamento" }, 400);

    const workflowSteps = await WorkflowModel.getRoomSteps(roomId);

    const workflowFilter: any = {};
    if (workflowSteps.length > 0) {
      workflowFilter.OR = workflowSteps.map((ws) => ({
        workflowId: ws.workflowId,
        currentStep: ws.stepOrder,
      }));
    }

    const roomServiceIds = await getRoomServiceIds(roomId);
    if (roomServiceIds.length === 0) {
      return c.json({ error: "Sala sem serviços vinculados" }, 404);
    }

    let alternationConfig = undefined;
    if (room.priorityAlternationCount > 0) {
      const recentCalls = await prisma.ticket.findMany({
        where: { roomId, createdAt: { gte: startOfDay }, calledAt: { not: null } },
        orderBy: { calledAt: 'desc' },
        take: room.priorityAlternationCount
      });
      alternationConfig = {
        maxPriorityInRow: room.priorityAlternationCount,
        recentCalls
      };
    }

    // Reivindicação atômica: outro operador pode pegar a mesma senha entre a leitura e a escrita.
    // O updateMany condicional (status = waiting) garante um único vencedor; o perdedor tenta a próxima.
    let updatedTicket: any = null;
    for (let attempt = 0; attempt < 3 && !updatedTicket; attempt++) {
      const waitingTickets = await prisma.ticket.findMany({
        where: {
          status: "waiting",
          createdAt: { gte: startOfDay },
          serviceId: { in: roomServiceIds },
          ...workflowFilter
        },
        include: { service: true },
        orderBy: { createdAt: "asc" },
        take: 100,
      });

      const nextTicket = getNextTicket(waitingTickets, alternationConfig);
      if (!nextTicket) return c.json({ error: "No tickets in queue" }, 404);

      const claimed = await prisma.ticket.updateMany({
        where: { id: nextTicket.id, status: "waiting" },
        data: { status: "called", calledAt: new Date(), roomId, operatorId },
      });
      if (claimed.count === 1) {
        updatedTicket = await prisma.ticket.findUnique({
          where: { id: nextTicket.id },
          include: { service: true, room: true },
        });
      }
    }
    if (!updatedTicket) return c.json({ error: "Fila alterada por outro operador, tente novamente" }, 409);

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

    await TicketEventRecorder.record({
      ticketId: updatedTicket.id, eventType: "called", roomId, operatorId,
      fromStatus: "waiting", toStatus: "called", step: updatedTicket.currentStep,
    });
    await broadcastUpdate(null, { type: "ticket_called", ticket: formatted, operatorId });
    return c.json({ ticket: formatted });
  }

  static async finishService(c: Context) {
    const prisma = db();
    const id = Number(c.req.param("id"));
    const { notes, unfit, operator_name } = await c.req.json().catch(() => ({}));
    const operatorId = getOperatorId(c);

    if (!operatorId) {
      return c.json({ error: NOT_IDENTIFIED }, 401);
    }

    const ticket = await TicketModel.findById(id);
    if (!ticket) return c.json({ error: "Ticket not found" }, 404);

    if (!["in_service", "paused"].includes(ticket.status)) {
      return c.json({ error: "O atendimento precisa estar em andamento para ser finalizado." }, 400);
    }

    // Qualquer ocupante da sala pode finalizar
    const deny = await assertRoomOccupant(ticket, operatorId, "Você precisa estar na sala deste atendimento para finalizar");
    if (deny) return c.json({ error: deny }, 403);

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

    // Acumula as notas com cabeçalho do operador
    const operatorLabel = resolveOperatorName(c, operator_name) || await getOperatorName(operatorId);
    const previousNotes = ticket.notes || "";

    let notesToSave: string | null = null;
    if (unfit && canFinalizeRoom) {
      const unfitEntry = buildNoteEntry(operatorLabel, (notes || "") + "\n[ATENDIMENTO FINALIZADO - PACIENTE INAPTO]");
      notesToSave = previousNotes ? `${previousNotes}\n\n${unfitEntry}` : unfitEntry;
    } else if (notes && notes.trim()) {
      const noteEntry = buildNoteEntry(operatorLabel, notes);
      notesToSave = previousNotes ? `${previousNotes}\n\n${noteEntry}` : noteEntry;
    } else {
      notesToSave = previousNotes || null;
    }

    await TicketModel.updateStatus(id, newStatus, {
      finishedAt: ["finished", "unfit"].includes(newStatus) ? new Date() : null,
      notes: notesToSave,
      currentStep: nextStep,
      workflowCompleted,
    });

    await TicketEventRecorder.record({
      ticketId: id,
      eventType: newStatus === "waiting" ? "forwarded" : "finished",
      roomId: ticket.roomId, operatorId,
      fromStatus: ticket.status, toStatus: newStatus,
      step: ticket.currentStep ?? 1,
      reason: newStatus === "unfit" ? "unfit" : null,
    });
    await broadcastUpdate(null, {
      type: ["finished", "unfit"].includes(newStatus) ? "ticket_finished" : "ticket_next_step",
      ticket_id: id,
      operatorId,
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
    const { room_id } = await c.req.json().catch(() => ({}));
    const roomId = Number(room_id);
    const operatorId = getOperatorId(c);

    if (!operatorId) {
      return c.json({ error: NOT_IDENTIFIED }, 401);
    }

    const room = await RoomModel.findById(roomId);
    if (!room) return c.json({ error: "Room not found" }, 404);

    const notOccupant = await requireOccupancy(c, roomId, operatorId);
    if (notOccupant) return notOccupant;
    const startOfDay = getStartOfToday();

    const activeTickets = await prisma.ticket.findMany({
      where: {
        roomId,
        operatorId,
        status: { in: ["called", "in_service", "paused"] },
        createdAt: { gte: startOfDay }
      },
      select: { status: true }
    });

    const activeCount = activeTickets.filter(t => ["called", "in_service"].includes(t.status)).length;
    const pausedCount = activeTickets.filter(t => t.status === "paused").length;
    const maxCapacity = room?.maxCapacity ?? 1;

    if (activeCount >= maxCapacity) {
      return c.json({ error: "Você já possui um atendimento em andamento" }, 400);
    }

    // Regra para capacidade = 1: se já tiver 1 pausada, ao chamar nova, terá 2 (o que é o limite máximo)
    if (activeCount + pausedCount >= maxCapacity + 1) {
      return c.json({ error: "Limite de senhas simultâneas atingido (finalize senhas pausadas primeiro)" }, 400);
    }

    const existing = await TicketModel.findById(id);
    if (!existing || !["waiting", "absent"].includes(existing.status)) {
      return c.json({ error: "Ticket not found or not in waiting status" }, 404);
    }

    // A sala só chama senhas dos serviços vinculados a ela
    const roomServiceIds = await getRoomServiceIds(roomId);
    if (!roomServiceIds.includes(existing.serviceId)) {
      return c.json({ error: "Esta senha não pertence a um serviço atendido por esta sala" }, 403);
    }

    const existingCalledRooms = (existing as any).calledRooms || "";
    const roomsList = existingCalledRooms.split(",").filter(Boolean);
    if (!roomsList.includes(String(roomId))) {
      roomsList.push(String(roomId));
    }
    const newCalledRooms = roomsList.join(",");

    const claimed = await prisma.ticket.updateMany({
      where: { id, status: existing.status },
      data: { status: "called", calledAt: new Date(), roomId, operatorId, calledRooms: newCalledRooms },
    });
    if (claimed.count !== 1) {
      return c.json({ error: "Senha já foi chamada por outro operador" }, 409);
    }
    const updated = await prisma.ticket.findUnique({
      where: { id },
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

    await TicketEventRecorder.record({
      ticketId: id, eventType: "called", roomId, operatorId,
      fromStatus: existing.status, toStatus: "called", step: updated.currentStep,
    });
    await broadcastUpdate(null, { type: "ticket_called", ticket: formatted, operatorId });
    return c.json({ success: true, ticket: formatted });
  }

  static async recallTicket(c: Context) {
    const id = Number(c.req.param("id"));
    const operatorId = getOperatorId(c);
    if (!operatorId) {
      return c.json({ error: NOT_IDENTIFIED }, 401);
    }
    // Verifica se o ticket existe e está em status que permite rechamada
    const existing = await db().ticket.findUnique({ where: { id } });
    if (!existing) return c.json({ error: "Ticket not found" }, 404);

    const deny = await assertRoomOccupant(existing, operatorId, "Você precisa estar na sala deste atendimento para rechamá-lo");
    if (deny) return c.json({ error: deny }, 403);

    if (!["called", "absent"].includes(existing.status)) {
      return c.json({ error: "Ticket cannot be recalled in current status" }, 400);
    }

    // Proteção anti-spam: impede rechamar a mesma senha antes de 15 segundos
    if (existing.calledAt) {
      const now = new Date().getTime();
      const lastCalled = new Date(existing.calledAt).getTime();
      if (now - lastCalled < 15000) {
        return c.json({ error: "Aguarde alguns segundos antes de chamar esta senha novamente." }, 429);
      }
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

    await TicketEventRecorder.record({
      ticketId: id, eventType: "recalled", roomId: existing.roomId, operatorId,
      fromStatus: existing.status, toStatus: "called", step: existing.currentStep,
    });
    await broadcastUpdate(null, { type: "ticket_called", ticket: formatted, operatorId });
    return c.json({ success: true });
  }

  static async startService(c: Context) {
    const id = Number(c.req.param("id"));
    const operatorId = getOperatorId(c);

    if (!operatorId) {
      return c.json({ error: NOT_IDENTIFIED }, 401);
    }

    const ticket = await TicketModel.findById(id);
    if (!ticket) {
      return c.json({ error: "Ticket not found" }, 404);
    }

    // Qualquer ocupante da sala pode iniciar; se já em atendimento por outro, ainda permite se for ocupante
    const deny = await assertRoomOccupant(
      ticket,
      operatorId,
      "Você precisa estar na sala deste atendimento para iniciá-lo"
    );
    if (deny) return c.json({ error: deny }, 403);

    await TicketModel.updateStatus(id, "in_service", { startedAt: new Date(), operatorId });
    await TicketEventRecorder.record({
      ticketId: id, eventType: "started", roomId: ticket.roomId, operatorId,
      fromStatus: ticket.status, toStatus: "in_service", step: ticket.currentStep,
    });
    await broadcastUpdate(null, { type: "ticket_started", ticket_id: id, operatorId });
    return c.json({ success: true });
  }

  static async pauseService(c: Context) {
    const id = Number(c.req.param("id"));
    const operatorId = getOperatorId(c);

    if (!operatorId) {
      return c.json({ error: NOT_IDENTIFIED }, 401);
    }

    const ticket = await TicketModel.findById(id);
    if (!ticket) {
      return c.json({ error: "Ticket not found" }, 404);
    }

    const deny = await assertRoomOccupant(ticket, operatorId, "Você precisa estar na sala deste atendimento para pausar");
    if (deny) return c.json({ error: deny }, 403);

    await TicketModel.updateStatus(id, "paused", { pausedAt: new Date() });
    await TicketEventRecorder.record({
      ticketId: id, eventType: "paused", roomId: ticket.roomId, operatorId,
      fromStatus: ticket.status, toStatus: "paused", step: ticket.currentStep,
    });
    await broadcastUpdate(null, { type: "ticket_started", ticket_id: id, operatorId });
    return c.json({ success: true });
  }

  static async resumeService(c: Context) {
    const id = Number(c.req.param("id"));
    const prisma = db();

    const operatorId = getOperatorId(c);

    if (!operatorId) {
      return c.json({ error: NOT_IDENTIFIED }, 401);
    }

    const ticket = await TicketModel.findById(id);
    if (!ticket) return c.json({ error: "Ticket not found" }, 404);

    const deny = await assertRoomOccupant(ticket, Number(operatorId), "Você precisa estar na sala deste atendimento para retomar");
    if (deny) return c.json({ error: deny }, 403);

    // Valida se não estourou a capacidade ao tentar retomar
    const activeCount = await prisma.ticket.count({
      where: {
        roomId: ticket.roomId || 0,
        operatorId,
        status: { in: ["called", "in_service"] },
        createdAt: { gte: getStartOfToday() }
      },
    });

    const room = ticket.roomId ? await RoomModel.findById(ticket.roomId) : null;
    if (activeCount >= (room?.maxCapacity ?? 1)) {
      return c.json({ error: "Você precisa finalizar o atendimento atual antes de retomar este." }, 400);
    }

    if (ticket.startedAt && ticket.pausedAt) {
      const pauseDuration = new Date().getTime() - new Date(ticket.pausedAt).getTime();
      const newStartedAt = new Date(new Date(ticket.startedAt).getTime() + pauseDuration);

      await TicketModel.updateStatus(id, "in_service", {
        startedAt: newStartedAt,
        pausedAt: null
      });
    } else {
      await TicketModel.updateStatus(id, "in_service", {
        pausedAt: null
      });
    }

    await TicketEventRecorder.record({
      ticketId: id, eventType: "resumed", roomId: ticket.roomId, operatorId,
      fromStatus: ticket.status, toStatus: "in_service", step: ticket.currentStep,
    });
    await broadcastUpdate(null, { type: "ticket_started", ticket_id: id, operatorId });
    return c.json({ success: true, notes: ticket.notes });
  }

  static async markAbsent(c: Context) {
    const id = Number(c.req.param("id"));
    const operatorId = getOperatorId(c);

    if (!operatorId) {
      return c.json({ error: NOT_IDENTIFIED }, 401);
    }

    const ticket = await TicketModel.findById(id);
    if (!ticket) {
      return c.json({ error: "Ticket not found" }, 404);
    }

    const deny = await assertRoomOccupant(ticket, Number(operatorId), "Você precisa estar na sala deste atendimento para marcar como ausente");
    if (deny) return c.json({ error: deny }, 403);


    // grava finishedAt para que apareça no histórico
    await TicketModel.updateStatus(id, "absent", { finishedAt: new Date() });
    await TicketEventRecorder.record({
      ticketId: id, eventType: "absent", roomId: ticket.roomId, operatorId: Number(operatorId),
      fromStatus: ticket.status, toStatus: "absent", step: ticket.currentStep,
    });
    await broadcastUpdate(null, { type: "ticket_started", ticket_id: id, operatorId });
    return c.json({ success: true });
  }

  static async cancelTicket(c: Context) {
    const id = Number(c.req.param("id"));
    const { notes, cancel_reason_id, operator_name } = await c.req.json().catch(() => ({}));

    const operatorId = getOperatorId(c);

    if (!operatorId) {
      return c.json({ error: NOT_IDENTIFIED }, 401);
    }

    const ticket = await TicketModel.findById(id);
    if (!ticket) {
      return c.json({ error: "Ticket not found" }, 404);
    }

    const deny = await assertRoomOccupant(ticket, Number(operatorId), "Você precisa estar na sala deste atendimento para cancelar");
    if (deny) return c.json({ error: deny }, 403);

    // Resolve o texto do motivo: motivo pré-cadastrado ou texto livre
    let cancelLabel = notes || 'Sem motivo';
    // Rótulo catalogado separado do texto livre: só ele pode ir para ticket_events.reason.
    let catalogReasonLabel: string | null = null;
    if (cancel_reason_id) {
      const reason = await db().roomCancelReason.findUnique({ where: { id: Number(cancel_reason_id) } });
      if (reason) {
        cancelLabel = reason.label;
        catalogReasonLabel = reason.label;
      }
    }

    const operatorLabel = resolveOperatorName(c, operator_name) || await getOperatorName(Number(operatorId));
    const cancelEntry = buildNoteEntry(operatorLabel, `[CANCELADO]: ${cancelLabel}`);
    const previousNotes = ticket.notes || "";
    const newNotes = previousNotes ? `${previousNotes}\n\n${cancelEntry}` : cancelEntry;

    // grava finishedAt para que apareça no histórico
    await TicketModel.updateStatus(id, "cancelled", { finishedAt: new Date(), notes: newNotes });
    // Só o motivo catalogado (label cadastrado) é registrado; texto livre do operador pode conter PII.
    await TicketEventRecorder.record({
      ticketId: id, eventType: "cancelled", roomId: ticket.roomId, operatorId: Number(operatorId),
      fromStatus: ticket.status, toStatus: "cancelled", step: ticket.currentStep,
      reason: catalogReasonLabel,
    });
    await broadcastUpdate(null, { type: "ticket_started", ticket_id: id, operatorId });
    return c.json({ success: true });
  }

  static async forwardTicket(c: Context) {
    const id = Number(c.req.param("id"));
    const { notes, operator_name } = await c.req.json().catch(() => ({}));
    const operatorId = getOperatorId(c);

    if (!operatorId) {
      return c.json({ error: NOT_IDENTIFIED }, 401);
    }

    const ticket = await TicketModel.findById(id);
    if (!ticket) return c.json({ error: "Ticket not found" }, 404);

    const deny = await assertRoomOccupant(ticket, operatorId, "Você precisa estar na sala deste atendimento para encaminhá-lo");
    if (deny) return c.json({ error: deny }, 403);

    const nextStep = ticket.workflowId ? (ticket.currentStep ?? 1) + 1 : (ticket.currentStep ?? 1);

    // Acumula as notas com cabeçalho do operador
    let notesToSave: string | null = ticket.notes || null;
    if (typeof notes === "string" && notes.trim()) {
      const operatorLabel = resolveOperatorName(c, operator_name) || await getOperatorName(operatorId);
      const noteEntry = buildNoteEntry(operatorLabel, notes);
      const previousNotes = ticket.notes || "";
      notesToSave = previousNotes ? `${previousNotes}

${noteEntry}` : noteEntry;
    }

    await TicketModel.updateStatus(id, "waiting", {
      finishedAt: new Date(),
      notes: notesToSave,
      currentStep: nextStep
    });
    await TicketEventRecorder.record({
      ticketId: id, eventType: "forwarded", roomId: ticket.roomId, operatorId,
      fromStatus: ticket.status, toStatus: "waiting", step: ticket.currentStep ?? 1,
    });

    await broadcastUpdate(null, { type: "ticket_next_step", ticket_id: id, operatorId });
    return c.json({ success: true });
  }

  static async getRoomCancelReasons(c: Context) {
    const roomId = Number(c.req.param("id"));
    const reasons = await db().roomCancelReason.findMany({
      where: { roomId, isActive: true },
      orderBy: { sortOrder: "asc" },
      select: { id: true, label: true, sortOrder: true }
    });
    return c.json(reasons);
  }
}
