import { Context } from "hono";
import { ROOM_TYPES } from "../../domain/domains.ts";
import { db } from "../../../../platform/db/prisma.ts";
import { UnitModel } from "../../infra/Unit.ts";
import { ServiceModel } from "../../infra/Service.ts";
import { TicketModel } from "../../infra/Ticket.ts";
import { TotemModel } from "../../infra/Totem.ts";
import { getBusinessDayStart, getStartOfToday } from "../../domain/dateUtils.ts";
import { RoomModel } from "../../infra/Room.ts";
import { RoomEvents } from "../../application/RoomEvents.ts";
import { getOperatorId } from "../../../../platform/auth/operatorId.ts";
import { TicketHistoryService } from "../../application/TicketHistoryService.ts";
import { parseId } from "../../../../platform/http/params.ts";
import { z } from "zod";

const MAX_OPERATORS_LIMIT = 50;
const MAX_SEARCH_LENGTH = 50;
const MAX_HISTORY_WINDOW = 10_000;

/**
 * Interpreta `max_operators` do corpo: `undefined` (ausente) = não altera; `null` = padrão global;
 * número inteiro 1..50 = override. Qualquer outra coisa é inválida.
 */
export function parseMaxOperators(
  raw: unknown
): { ok: true; value: number | null | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) return { ok: true, value: null };
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > MAX_OPERATORS_LIMIT) return { ok: false };
  return { ok: true, value: n };
}

const MAX_INT = 2_147_483_647;

/** Inteiro (número ou string numérica) dentro de [min, max]. */
const intRange = (min: number, max: number) =>
  z
    .union([z.number(), z.string().trim().regex(/^\d+$/).transform(Number)])
    .pipe(z.number().int().min(min).max(max));

const roomBaseShape = {
  unit_id: intRange(1, MAX_INT),
  name: z.string().trim().min(1).max(100),
  room_type: z.enum(ROOM_TYPES),
  max_capacity: intRange(1, 100),
  priority_alternation_count: intRange(0, 100),
};

const createRoomSchema = z.object({
  ...roomBaseShape,
  room_type: roomBaseShape.room_type.default("guiche"),
  max_capacity: roomBaseShape.max_capacity.default(1),
  priority_alternation_count: roomBaseShape.priority_alternation_count.default(0),
});

/** Campo ausente = não altera. */
const updateRoomSchema = z.object(roomBaseShape).partial();

const invalidRoomResponse = (c: Context, error: z.ZodError) =>
  c.json(
    {
      error: "Dados da sala inválidos",
      code: "INVALID_ROOM",
      fields: Object.fromEntries(error.issues.map((i) => [String(i.path[0] ?? "body"), i.message])),
    },
    400
  );

const invalidMaxOperators = (c: Context) =>
  c.json(
    { error: `max_operators deve ser null (padrão global) ou um inteiro entre 1 e ${MAX_OPERATORS_LIMIT}`, code: "INVALID_MAX_OPERATORS" },
    400
  );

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

    const pageRaw = parseInt(c.req.query("page") || "1", 10);
    const limitRaw = parseInt(c.req.query("limit") || "20", 10);
    const limit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.min(limitRaw, 100) : 20;
    // Teto de offset (page*limit <= MAX_HISTORY_WINDOW): page acima do teto é limitada à última página alcançável.
    const maxPage = Math.max(1, Math.floor(MAX_HISTORY_WINDOW / limit));
    const page = Number.isFinite(pageRaw) && pageRaw >= 1 ? Math.min(pageRaw, maxPage) : 1;
    const search = (c.req.query("search") || "").slice(0, MAX_SEARCH_LENGTH);
    const unitIdRaw = c.req.query("unitId");
    const unitId = unitIdRaw !== undefined ? parseId(unitIdRaw) : undefined;
    const serviceIdRaw = c.req.query("serviceId");
    const serviceId = serviceIdRaw !== undefined ? parseId(serviceIdRaw) : undefined;
    const from = c.req.query("from");
    const to = c.req.query("to");

    if (unitId === null) {
      return c.json({ error: "unitId inválido" }, 400);
    }
    if (serviceId === null) {
      return c.json({ error: "serviceId inválido" }, 400);
    }
    const fromDate = from ? new Date(from) : undefined;
    const toDate = to ? new Date(to) : undefined;
    if ((fromDate && isNaN(fromDate.getTime())) || (toDate && isNaN(toDate.getTime()))) {
      return c.json({ error: "Datas inválidas (from/to)" }, 400);
    }
    if (fromDate && toDate && fromDate.getTime() > toDate.getTime()) {
      return c.json({ error: "Período inválido: a data inicial (from) é posterior à final (to)" }, 400);
    }

    const skip = (page - 1) * limit;

    const where: any = {
      OR: [
        { ticketNumber: { contains: search, mode: "insensitive" } },
        { service: { name: { contains: search, mode: "insensitive" } } },
        // Busca pelo nome do usuário: só quem tem acompanhamento.historico.ler chega aqui.
        { customerName: { contains: search, mode: "insensitive" } },
      ],
    };

    if (unitId) where.unitId = unitId;
    if (serviceId) where.serviceId = serviceId;
    if (from || to) {
      where.createdAt = {};
      if (fromDate) where.createdAt.gte = fromDate;
      if (toDate) where.createdAt.lte = toDate;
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

    // 1 query de eventos + 1 de nomes para a página toda; degrada (legacy) sem lançar
    const summaries = await TicketHistoryService.summaries(tickets);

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

        // Rastreabilidade (operadores, tempos, transferências)
        summary: summaries.get(t.id) ?? null,
      })),
      total,
      pages: Math.ceil(total / limit),
    });
  }

  /** Linha do tempo de uma senha (admin; sem customer_name/notes). Sem escopo por unidade, como /admin/tickets. */
  static async getTicketTimeline(c: Context) {
    const id = parseId(c.req.param("id"));
    if (id === null) return c.json({ error: "Parâmetro id inválido", code: "INVALID_ID" }, 400);
    const timeline = await TicketHistoryService.timeline(id);
    if (!timeline) return c.json({ error: "Senha não encontrada", code: "TICKET_NOT_FOUND" }, 404);
    return c.json(timeline);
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

  static async createRoom(c: Context) {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") return c.json({ error: "Corpo inválido", code: "INVALID_ROOM" }, 400);
    const { max_operators, can_finalize } = body;
    const max = parseMaxOperators(max_operators);
    if (!max.ok) return invalidMaxOperators(c);

    const parsed = createRoomSchema.safeParse(body);
    if (!parsed.success) return invalidRoomResponse(c, parsed.error);
    const data = parsed.data;

    const room = await RoomModel.create({
      unitId: data.unit_id,
      name: data.name,
      roomType: data.room_type,
      maxCapacity: data.max_capacity,
      maxOperators: max.value ?? null,
      canFinalize: can_finalize === 1 || can_finalize === true,
      priorityAlternationCount: data.priority_alternation_count,
    });
    await RoomEvents.roomsUpdated();
    return c.json(room);
  }

  /** `max_operators` ausente NÃO altera o valor atual; `null` volta ao padrão global. */
  static async updateRoom(c: Context) {
    const id = Number(c.req.param("id"));
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") return c.json({ error: "Corpo inválido", code: "INVALID_ROOM" }, 400);
    const max = parseMaxOperators(body.max_operators);
    if (!max.ok) return invalidMaxOperators(c);

    const parsed = updateRoomSchema.safeParse(body);
    if (!parsed.success) return invalidRoomResponse(c, parsed.error);
    const data = parsed.data;

    await RoomModel.update(id, {
      ...(data.unit_id !== undefined ? { unitId: data.unit_id } : {}),
      ...(data.name !== undefined ? { name: data.name } : {}),
      ...(data.room_type !== undefined ? { roomType: data.room_type } : {}),
      ...(data.max_capacity !== undefined ? { maxCapacity: data.max_capacity } : {}),
      ...(max.value !== undefined ? { maxOperators: max.value } : {}),
      // Campo ausente = não altera (antes zerava can_finalize e priority_alternation_count)
      ...(body.can_finalize !== undefined ? { canFinalize: body.can_finalize === 1 || body.can_finalize === true } : {}),
      ...(data.priority_alternation_count !== undefined
        ? { priorityAlternationCount: data.priority_alternation_count }
        : {}),
    });
    if (max.value !== undefined) await RoomEvents.roomState(id);
    await RoomEvents.roomsUpdated();
    return c.json({ success: true });
  }

  /** Ativa/desativa a sala. Ao desativar, os ocupantes são liberados (tickets ficam intocados). */
  static async toggleRoom(c: Context) {
    const id = Number(c.req.param("id"));
    const result = await RoomModel.toggleActive(id);
    if (!result) return c.json({ error: "Sala não encontrada", code: "ROOM_NOT_FOUND" }, 404);

    const adminId = getOperatorId(c);
    for (const o of result.removed) {
      await RoomEvents.released(id, o.operatorId, { forced: true, by_admin_id: adminId, reason: "room_deactivated" });
    }
    await RoomEvents.roomState(id);
    await RoomEvents.roomsUpdated();
    return c.json({ success: true, is_active: result.room.isActive ? 1 : 0 });
  }

  /** Derruba um ocupante (`operator_id`) ou todos (ausente). Sem bloqueio de reocupação manual. */
  static async releaseOccupant(c: Context) {
    const id = Number(c.req.param("id"));
    const body = await c.req.json().catch(() => ({}));

    let operatorId: number | undefined;
    if (body.operator_id !== undefined && body.operator_id !== null) {
      const n = body.operator_id;
      if (typeof n !== "number" || !Number.isInteger(n) || n <= 0) {
        return c.json({ error: "operator_id deve ser um inteiro positivo", code: "INVALID_OPERATOR_ID" }, 400);
      }
      operatorId = n;
    }

    const room = await RoomModel.findById(id);
    if (!room) return c.json({ error: "Sala não encontrada", code: "ROOM_NOT_FOUND" }, 404);

    const adminId = getOperatorId(c);
    console.info("[releaseOccupant]", JSON.stringify({ admin_id: adminId, operator_id: operatorId ?? null, room_id: id }));

    const removed = await RoomModel.forceRelease(id, operatorId);
    for (const o of removed) {
      await RoomEvents.released(id, o.operatorId, { forced: true, by_admin_id: adminId });
    }
    if (removed.length > 0) await RoomEvents.roomsUpdated();

    const occupants = await RoomModel.listOccupants(id);
    return c.json({ success: true, was_occupant: removed.length > 0, occupants });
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
