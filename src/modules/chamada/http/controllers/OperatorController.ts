import { Context } from "hono";
import { db } from "../../../../platform/db/prisma.ts";
import { TicketModel } from "../../infra/Ticket.ts";
import { WorkflowModel } from "../../infra/Workflow.ts";
import { RoomModel, type ClaimResult } from "../../infra/Room.ts";
import { ACTIVE_TICKET_STATUSES } from "../../domain/ticketStatus.ts";
import { OperatorDirectoryModel } from "../../infra/OperatorDirectory.ts";
import { calculateWaitingTime, getNextTicket } from "../../domain/ticketQueue.ts";
import { getOperatorId } from "../../../../platform/auth/operatorId.ts";
import { broadcastUpdate } from "../../infra/realtime/websocket.ts";
import { RoomEvents } from "../../application/RoomEvents.ts";
import { SettingsService } from "../../application/SettingsService.ts";
import { getTombstone, setTombstone } from "../../application/OccupancyTombstones.ts";
import { hasPermission } from "../../../../platform/auth/requirePermission.ts";
import { currentEmpresaId } from "../../../../platform/tenant/tenantContext.ts";
import { CHAMADA_PERMISSION } from "../../domain/permissions.ts";
import { getStartOfToday } from "../../domain/dateUtils.ts";
import { TicketEventRecorder } from "../../application/TicketEventRecorder.ts";
import { authenticatedOperatorName, firstName } from "../../domain/operatorName.ts";
import { loadPriorityCatalog, resolvePriorityInfo } from "../../domain/priorityInfo.ts";
import { outOfOrderLabel } from "../../domain/outOfOrder.ts";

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
    hour: '2-digit', minute: '2-digit',
    timeZone: 'America/Sao_Paulo',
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

/**
 * Nome do operador: SEMPRE o do usuário autenticado (barramento) quando existir; o `operator_name`
 * do corpo (máx. 120 chars) é só fallback quando o servidor não tem nome.
 */
function resolveOperatorName(c: Context, bodyName: unknown): string | undefined {
  return firstName([authenticatedOperatorName(c), bodyName]);
}

/** Converte falha de `RoomModel.claim` na resposta HTTP correspondente. */
/** Serviços vinculados à sala. Sala sem serviços não atende (nem lista) nenhuma senha. */
async function getRoomServiceIds(roomId: number): Promise<number[]> {
  const links = await db().serviceRoom.findMany({ where: { roomId }, select: { serviceId: true } });
  return links.map((l: { serviceId: number }) => l.serviceId);
}

/** Status de origem permitidos por ação do operador (guard + UPDATE condicional). */
const ACTIVE_FROM = ACTIVE_TICKET_STATUSES;
const START_FROM = ["called"];
const PAUSE_FROM = ["in_service"];
const RESUME_FROM = ["paused"];
const FINISH_FROM = ["in_service", "paused"];

const NOTES_MAX = 2000;

/** Texto livre do operador: só string, truncado (nunca confia no tipo/tamanho do corpo). */
function cleanNotes(value: unknown): string | undefined {
  return typeof value === "string" ? value.slice(0, NOTES_MAX) : undefined;
}

/** `room_id` do corpo: inteiro positivo ou null. */
function parseRoomId(value: unknown): number | null {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

const invalidRoomIdResponse = (c: Context) => c.json({ error: "room_id inválido" }, 400);

/**
 * 409: a senha não está mais no status esperado (outra ação/operador mudou antes). Nada é gravado.
 * Log sem PII (só ids, status e ação).
 */
function invalidStatusResponse(c: Context, action: string, ticketId: number, operatorId: number, currentStatus = "alterado_em_corrida") {
  console.warn(`[INVALID_TICKET_STATUS] action=${action} ticketId=${ticketId} operatorId=${operatorId} status=${currentStatus}`);
  return c.json(
    { error: "Esta senha mudou de situação e não permite mais esta ação. A tela será atualizada.", code: "INVALID_TICKET_STATUS" },
    409
  );
}

/** Checagem prévia (erro rápido); a garantia contra corrida é o `TicketModel.updateStatusIf`. */
function guardStatus(c: Context, ticket: { id: number; status: string }, allowedFrom: string[], action: string, operatorId: number) {
  return allowedFrom.includes(ticket.status) ? null : invalidStatusResponse(c, action, ticket.id, operatorId, ticket.status);
}

/**
 * Payload do broadcast de senha chamada: sem dados do paciente (notes/customerName). Nenhum consumidor
 * usa esses campos (telas públicas e operador só reagem ao `type` e refazem o fetch).
 */
function toBroadcastTicket(formatted: Record<string, any>) {
  const { notes: _n, customerName: _c, customer_name: _cn, ...safe } = formatted;
  return safe;
}

/**
 * Capacidade de simultâneas do operador na sala (mesma regra para chamar e rechamar ausente).
 * Retorna a mensagem de bloqueio ou null.
 */
async function capacityError(roomId: number, operatorId: number, maxCapacity: number): Promise<string | null> {
  const activeTickets = await db().ticket.findMany({
    where: { roomId, operatorId, status: { in: ACTIVE_FROM }, createdAt: { gte: getStartOfToday() } },
    select: { status: true },
  });
  const activeCount = activeTickets.filter((t: { status: string }) => ["called", "in_service"].includes(t.status)).length;
  const pausedCount = activeTickets.filter((t: { status: string }) => t.status === "paused").length;
  if (activeCount >= maxCapacity) return "Você já possui um atendimento em andamento";
  // Capacidade 1: 1 pausada + a nova = 2 (limite máximo)
  if (activeCount + pausedCount >= maxCapacity + 1) {
    return "Limite de senhas simultâneas atingido (finalize senhas pausadas primeiro)";
  }
  return null;
}

function claimErrorResponse(c: Context, result: Exclude<ClaimResult, { status: "ok" }>) {
  if (result.status === "already_in_other_room") {
    const where = result.roomName ? `na sala "${result.roomName}"` : "em outra sala";
    return c.json(
      { error: `Você tem um atendimento em andamento ${where}. Finalize-o antes de ocupar esta sala.`, code: "ALREADY_IN_OTHER_ROOM" },
      409
    );
  }
  if (result.status === "not_found") {
    return c.json({ error: "Sala não encontrada", code: "ROOM_NOT_FOUND" }, 404);
  }
  if (result.status === "inactive") {
    return c.json({ error: "Essa sala está inativa", code: "ROOM_INACTIVE" }, 409);
  }
  return c.json({ error: "Essa sala já está com o número máximo de operadores", code: "ROOM_FULL" }, 409);
}

/**
 * Quem pode entrar como ocupante EXTRA numa sala lotada: tem `cadastros.salas.liberar` (no modo barramento, só o administrador).
 * Fail-closed: sem contexto de autenticação ou fonte de permissões indisponível => false (log sem PII, dentro de hasPermission).
 */
function canOverrideRoomLimit(c: Context): Promise<boolean> {
  return hasPermission(c, CHAMADA_PERMISSION.CADASTROS_SALAS_LIBERAR);
}

/** Chamar senha exige ocupação válida da sala (nunca ocupa implicitamente). */
async function requireOccupancy(c: Context, roomId: number, operatorId: number) {
  const deny = await assertRoomOccupant({ roomId }, operatorId, "Você precisa ocupar a sala para chamar senhas");
  if (!deny) return null;
  return c.json({ error: deny, code: "NOT_OCCUPANT" }, 409);
}

/**
 * Quantas prioridades seguidas a sala chama antes de 1 normal. A regra é da ETAPA do fluxo em que a sala atende (a primeira
 * etapa com valor definido, de fluxo ativo); sem etapa com regra própria vale o valor antigo gravado na sala.
 */
async function alternationCountFor(roomId: number, room: { priorityAlternationCount: number }): Promise<number> {
  const link = await db().workflowStepRoom.findFirst({
    where: { roomId, workflowStep: { priorityAlternationCount: { not: null }, workflow: { isActive: true } } },
    orderBy: { workflowStepId: "asc" },
    select: { workflowStep: { select: { priorityAlternationCount: true } } },
  });
  return link?.workflowStep.priorityAlternationCount ?? room.priorityAlternationCount;
}

/** Nível de fila de cada senha prioritária (catálogo; senha sem tipo catalogado = nível 1). Maior nível é chamado primeiro. */
async function levelOfFn(): Promise<(t: { priorityType?: string | null }) => number> {
  const catalog = await loadPriorityCatalog();
  return (t) => catalog.get(t.priorityType ?? "")?.level ?? 1;
}

/** Configuração de alternância de prioridade da sala (últimas chamadas do dia), ou undefined se desligada. */
async function alternationFor(roomId: number, room: { priorityAlternationCount: number }, startOfDay: Date) {
  const count = await alternationCountFor(roomId, room);
  if (!(count > 0)) return undefined;
  const recentCalls = await db().ticket.findMany({
    where: { roomId, createdAt: { gte: startOfDay }, calledAt: { not: null } },
    orderBy: { calledAt: "desc" },
    take: count,
  });
  return { maxPriorityInRow: count, recentCalls };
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

    let claimed = await RoomModel.claim(id, operatorId, operatorName);
    // Sala lotada: quem tem cadastros.salas.liberar (administrador; decidido só quando necessário) entra como ocupante extra.
    // O novo claim reavalia tudo sob o lock da sala/operador (sem corrida).
    if (claimed.status === "full" && (await canOverrideRoomLimit(c))) {
      claimed = await RoomModel.claim(id, operatorId, operatorName, { allowOverMax: true });
      if (claimed.status === "ok") console.log(`[claimRoom] admin override room=${id} operatorId=${operatorId}`);
    }
    if (claimed.status !== "ok") return claimErrorResponse(c, claimed);
    // Best-effort (nunca lança): alimenta o nome do operador para o ranking do analytics.
    // Só o nome autenticado é persistido (o operator_name do corpo é controlado pelo cliente).
    await OperatorDirectoryModel.remember(operatorId, authenticatedOperatorName(c));

    console.log(`[claimRoom] room=${id} operatorId=${operatorId}`);
    // Salas em que o operador estava foram liberadas pelo claim (uma sala por vez)
    for (const releasedRoomId of claimed.releasedRoomIds) {
      setTombstone(releasedRoomId, operatorId, "released");
      await RoomEvents.released(releasedRoomId, operatorId, { forced: false });
    }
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

    // Atendendo (chamada/em atendimento) não pode largar a sala; pausada pode
    if (await RoomModel.hasActiveTicket(id, operatorId, ["called", "in_service"])) {
      return c.json(
        {
          error: "Você tem uma senha chamada ou em atendimento nesta sala. Finalize, pause ou marque como ausente antes de sair.",
          code: "ROOM_HAS_ACTIVE_TICKET",
        },
        409
      );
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

    // Notas e nomes de pacientes só para quem ocupa a sala
    const notOccupant = await assertRoomOccupant({ roomId }, operatorId, "Você precisa ocupar a sala para ver os atendimentos");
    if (notOccupant) return c.json({ error: notOccupant, code: "NOT_OCCUPANT" }, 403);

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
    // 1) Senhas ausentes da sala hoje: visíveis a QUALQUER ocupante (qualquer um pode rechamar)
    // 2) Do operador: finalizadas/canceladas/inaptas nesta sala hoje e as que ele concluiu (finishedAt)
    // 3) Do operador: senhas que passaram para a próxima etapa (status=waiting) mas foram atendidas aqui
    const historyWhere: any = {
      roomId,
      OR: [
        { status: "absent", createdAt: { gte: startOfDay } },
        {
          operatorId,
          OR: [
            { status: { in: ["finished", "cancelled", "unfit"] }, createdAt: { gte: startOfDay } },
            { finishedAt: { gte: startOfDay } },
            { status: "waiting", updatedAt: { gte: startOfDay }, finishedAt: null },
          ],
        },
      ],
    };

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
        AND empresa_operadora_id = $3
    `;
    const empresaId = currentEmpresaId();
    const avgResult = operatorId
      ? await prisma.$queryRawUnsafe<{ avg_seconds: number }[]>(avgQueryBase + ` AND operator_id = $4`, roomId, startOfDay, empresaId, operatorId)
      : await prisma.$queryRawUnsafe<{ avg_seconds: number }[]>(avgQueryBase, roomId, startOfDay, empresaId);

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

    const priorityCatalog = await loadPriorityCatalog();

    // Próxima senha pela MESMA regra do "Chamar próximo" (prioridade + alternância): a tela marca as demais como "fora da ordem".
    const nextTicket = getNextTicket(queueTickets, await alternationFor(roomId, room, startOfDay), await levelOfFn());

    // Motivo catalogado do encerramento (cancelada/inapta) para o histórico; nunca texto livre.
    const closedIds = history.filter((t: any) => ["cancelled", "unfit"].includes(t.status)).map((t: any) => t.id);
    const closeEvents = closedIds.length
      ? await prisma.ticketEvent.findMany({
          where: { ticketId: { in: closedIds }, eventType: { in: ["cancelled", "finished"] }, reason: { not: null } },
          orderBy: { occurredAt: "desc" },
          select: { ticketId: true, reason: true },
        })
      : [];
    const closeReason = new Map<number, string>();
    for (const e of closeEvents) if (!closeReason.has(e.ticketId) && e.reason) closeReason.set(e.ticketId, e.reason);

    return c.json({
      server_time: new Date().toISOString(),
      next_ticket_id: nextTicket?.id ?? null,
      currentTickets: activeTickets.map((t: any) => ({
        ...t,
        ticket_number: t.ticketNumber,
        service_name: t.service?.name,
        color: t.service?.color,
        is_priority: t.isPriority ? 1 : 0,
        ...resolvePriorityInfo(t, priorityCatalog),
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
        ...resolvePriorityInfo(t, priorityCatalog),
        waiting_time: calculateWaitingTime(t.createdAt),
        customer_name: t.customerName,
      })),
      history: history.map((t: any) => ({
        ...t,
        ticket_number: t.ticketNumber,
        service_name: t.service?.name,
        is_priority: t.isPriority ? 1 : 0,
        ...resolvePriorityInfo(t, priorityCatalog),
        customer_name: t.customerName,
        // Garante que o status exibido no front é coerente: waiting após este operador = step_done
        _display_status: t.status === "waiting" ? "step_done" : t.status,
        finish_reason: closeReason.get(t.id) ?? null,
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
    const roomId = parseRoomId(room_id);
    const operatorId = getOperatorId(c);

    if (!operatorId) {
      return c.json({ error: NOT_IDENTIFIED }, 401);
    }
    if (roomId === null) return invalidRoomIdResponse(c);

    const room = await RoomModel.findById(roomId);
    if (!room) return c.json({ error: "Sala não encontrada" }, 404);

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

    const alternationConfig = await alternationFor(roomId, room, startOfDay);
    const levelOf = await levelOfFn();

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

      const nextTicket = getNextTicket(waitingTickets, alternationConfig, levelOf);
      if (!nextTicket) return c.json({ error: "Nenhuma senha na fila" }, 404);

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
      ...resolvePriorityInfo(updatedTicket, await loadPriorityCatalog()),
      waiting_time: calculateWaitingTime(updatedTicket.createdAt),
      customer_name: updatedTicket.customerName,
    };

    await TicketEventRecorder.record({
      ticketId: updatedTicket.id, eventType: "called", roomId, operatorId,
      fromStatus: "waiting", toStatus: "called", step: updatedTicket.currentStep,
    });
    await broadcastUpdate(null, { type: "ticket_called", ticket: toBroadcastTicket(formatted), operatorId });
    return c.json({ ticket: formatted });
  }

  static async finishService(c: Context) {
    const id = Number(c.req.param("id"));
    const { notes: rawNotes, unfit, operator_name } = await c.req.json().catch(() => ({}));
    const notes = cleanNotes(rawNotes);
    const operatorId = getOperatorId(c);

    if (!operatorId) {
      return c.json({ error: NOT_IDENTIFIED }, 401);
    }

    const ticket = await TicketModel.findById(id);
    if (!ticket) return c.json({ error: "Senha não encontrada" }, 404);

    // Qualquer ocupante da sala pode finalizar
    const deny = await assertRoomOccupant(ticket, operatorId, "Você precisa estar na sala deste atendimento para finalizar");
    if (deny) return c.json({ error: deny }, 403);

    const badStatus = guardStatus(c, ticket, FINISH_FROM, "finish", operatorId);
    if (badStatus) return badStatus;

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

    let notesToSave: string | null;
    if (unfit && canFinalizeRoom) {
      const unfitEntry = buildNoteEntry(operatorLabel, (notes || "") + "\n[ATENDIMENTO FINALIZADO - PACIENTE INAPTO]");
      notesToSave = previousNotes ? `${previousNotes}\n\n${unfitEntry}` : unfitEntry;
    } else if (notes && notes.trim()) {
      const noteEntry = buildNoteEntry(operatorLabel, notes);
      notesToSave = previousNotes ? `${previousNotes}\n\n${noteEntry}` : noteEntry;
    } else {
      notesToSave = previousNotes || null;
    }

    const updated = await TicketModel.updateStatusIf(id, FINISH_FROM, newStatus, {
      finishedAt: ["finished", "unfit"].includes(newStatus) ? new Date() : null,
      notes: notesToSave,
      currentStep: nextStep,
      workflowCompleted,
    }, { roomId: ticket.roomId });
    if (!updated) return invalidStatusResponse(c, "finish", id, operatorId);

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
    const { room_id, out_of_order_reason } = await c.req.json().catch(() => ({}));
    const roomId = parseRoomId(room_id);
    const operatorId = getOperatorId(c);

    if (!operatorId) {
      return c.json({ error: NOT_IDENTIFIED }, 401);
    }
    if (roomId === null) return invalidRoomIdResponse(c);

    // Chamada fora da ordem: o motivo é obrigatório quando informado e precisa ser catalogado.
    let outOfOrderReason: string | null = null;
    if (out_of_order_reason !== undefined && out_of_order_reason !== null) {
      outOfOrderReason = outOfOrderLabel(out_of_order_reason);
      if (!outOfOrderReason) return c.json({ error: "Motivo de chamada fora da ordem inválido" }, 400);
    }

    const room = await RoomModel.findById(roomId);
    if (!room) return c.json({ error: "Sala não encontrada" }, 404);

    const notOccupant = await requireOccupancy(c, roomId, operatorId);
    if (notOccupant) return notOccupant;
    const blocked = await capacityError(roomId, operatorId, room.maxCapacity ?? 1);
    if (blocked) return c.json({ error: blocked }, 400);

    const existing = await TicketModel.findById(id);
    if (!existing || !["waiting", "absent"].includes(existing.status)) {
      return c.json({ error: "Senha não encontrada ou não está aguardando" }, 404);
    }

    // A sala só chama senhas dos serviços vinculados a ela
    const roomServiceIds = await getRoomServiceIds(roomId);
    if (!roomServiceIds.includes(existing.serviceId)) {
      return c.json({ error: "Esta senha não pertence a um serviço atendido por esta sala" }, 403);
    }

    const claimed = await prisma.ticket.updateMany({
      where: { id, status: existing.status },
      data: { status: "called", calledAt: new Date(), roomId, operatorId },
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
      ...resolvePriorityInfo(updated, await loadPriorityCatalog()),
      waiting_time: calculateWaitingTime(updated.createdAt),
      customer_name: updated.customerName,
    };

    await TicketEventRecorder.record({
      ticketId: id, eventType: "called", roomId, operatorId,
      fromStatus: existing.status, toStatus: "called", step: updated.currentStep,
      reason: outOfOrderReason,
    });
    await broadcastUpdate(null, { type: "ticket_called", ticket: toBroadcastTicket(formatted), operatorId });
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
    if (!existing) return c.json({ error: "Senha não encontrada" }, 404);

    const deny = await assertRoomOccupant(existing, operatorId, "Você precisa estar na sala deste atendimento para rechamá-lo");
    if (deny) return c.json({ error: deny }, 403);

    if (!["called", "absent"].includes(existing.status)) {
      return invalidStatusResponse(c, "recall", id, operatorId, existing.status);
    }

    // Proteção anti-spam: impede rechamar a mesma senha antes de 15 segundos
    if (existing.calledAt) {
      const now = new Date().getTime();
      const lastCalled = new Date(existing.calledAt).getTime();
      if (now - lastCalled < 15000) {
        return c.json({ error: "Aguarde alguns segundos antes de chamar esta senha novamente." }, 429);
      }
    }

    // Rechamar uma ausente reocupa uma vaga do operador: mesma capacidade de chamar uma senha nova
    if (existing.status === "absent") {
      const room = await RoomModel.findById(existing.roomId as number);
      const blocked = await capacityError(existing.roomId as number, operatorId, room?.maxCapacity ?? 1);
      if (blocked) return c.json({ error: blocked }, 400);
    }

    // Condicionado ao status E ao calledAt lido: dois recalls concorrentes geram um só evento.
    // Status volta para "called" para reaparecer no currentTickets; a senha passa a ser de quem rechamou.
    const recalled = await TicketModel.updateStatusIf(
      id, [existing.status], "called",
      { calledAt: new Date(), operatorId, finishedAt: null, pausedAt: null },
      { roomId: existing.roomId as number, calledAt: existing.calledAt },
    );
    if (!recalled) return invalidStatusResponse(c, "recall", id, operatorId);
    const ticket = await db().ticket.findUnique({
      where: { id },
      include: { service: true, room: true },
    });
    if (!ticket) return c.json({ error: "Senha não encontrada" }, 404);

    const formatted = {
      ...ticket,
      ticket_number: ticket.ticketNumber,
      service_name: ticket.service?.name,
      color: ticket.service?.color,
      room_name: ticket.room?.name,
      is_priority: ticket.isPriority ? 1 : 0,
      ...resolvePriorityInfo(ticket, await loadPriorityCatalog()),
      waiting_time: calculateWaitingTime(ticket.createdAt),
      customer_name: ticket.customerName,
    };

    await TicketEventRecorder.record({
      ticketId: id, eventType: "recalled", roomId: existing.roomId, operatorId,
      fromStatus: existing.status, toStatus: "called", step: existing.currentStep,
    });
    await broadcastUpdate(null, { type: "ticket_called", ticket: toBroadcastTicket(formatted), operatorId });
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
      return c.json({ error: "Senha não encontrada" }, 404);
    }

    // Qualquer ocupante da sala pode iniciar; se já em atendimento por outro, ainda permite se for ocupante
    const deny = await assertRoomOccupant(
      ticket,
      operatorId,
      "Você precisa estar na sala deste atendimento para iniciá-lo"
    );
    if (deny) return c.json({ error: deny }, 403);

    const badStatus = guardStatus(c, ticket, START_FROM, "start", operatorId);
    if (badStatus) return badStatus;

    const updated = await TicketModel.updateStatusIf(id, START_FROM, "in_service", { startedAt: new Date(), operatorId }, { roomId: ticket.roomId });
    if (!updated) return invalidStatusResponse(c, "start", id, operatorId);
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
      return c.json({ error: "Senha não encontrada" }, 404);
    }

    const deny = await assertRoomOccupant(ticket, operatorId, "Você precisa estar na sala deste atendimento para pausar");
    if (deny) return c.json({ error: deny }, 403);

    const badStatus = guardStatus(c, ticket, PAUSE_FROM, "pause", operatorId);
    if (badStatus) return badStatus;

    const updated = await TicketModel.updateStatusIf(id, PAUSE_FROM, "paused", { pausedAt: new Date() }, { roomId: ticket.roomId });
    if (!updated) return invalidStatusResponse(c, "pause", id, operatorId);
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
    if (!ticket) return c.json({ error: "Senha não encontrada" }, 404);

    const deny = await assertRoomOccupant(ticket, Number(operatorId), "Você precisa estar na sala deste atendimento para retomar");
    if (deny) return c.json({ error: deny }, 403);

    const badStatus = guardStatus(c, ticket, RESUME_FROM, "resume", operatorId);
    if (badStatus) return badStatus;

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

    let resumeData: { startedAt?: Date; pausedAt: null; operatorId: number } = { pausedAt: null, operatorId };
    if (ticket.startedAt && ticket.pausedAt) {
      const pauseDuration = new Date().getTime() - new Date(ticket.pausedAt).getTime();
      resumeData = { ...resumeData, startedAt: new Date(new Date(ticket.startedAt).getTime() + pauseDuration) };
    }
    const updated = await TicketModel.updateStatusIf(id, RESUME_FROM, "in_service", resumeData, { roomId: ticket.roomId });
    if (!updated) return invalidStatusResponse(c, "resume", id, operatorId);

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
      return c.json({ error: "Senha não encontrada" }, 404);
    }

    const deny = await assertRoomOccupant(ticket, Number(operatorId), "Você precisa estar na sala deste atendimento para marcar como ausente");
    if (deny) return c.json({ error: deny }, 403);


    const badStatus = guardStatus(c, ticket, ACTIVE_FROM, "absent", Number(operatorId));
    if (badStatus) return badStatus;

    // grava finishedAt para que apareça no histórico
    const updated = await TicketModel.updateStatusIf(id, ACTIVE_FROM, "absent", { finishedAt: new Date() }, { roomId: ticket.roomId });
    if (!updated) return invalidStatusResponse(c, "absent", id, Number(operatorId));
    console.log(`[markAbsent] ticketId=${id} operatorId=${operatorId} from_status=${ticket.status}`);
    await TicketEventRecorder.record({
      ticketId: id, eventType: "absent", roomId: ticket.roomId, operatorId: Number(operatorId),
      fromStatus: ticket.status, toStatus: "absent", step: ticket.currentStep,
    });
    await broadcastUpdate(null, { type: "ticket_started", ticket_id: id, operatorId });
    return c.json({ success: true });
  }

  static async cancelTicket(c: Context) {
    const id = Number(c.req.param("id"));
    const { notes: rawNotes, cancel_reason_id, operator_name, observation: rawObservation } = await c.req.json().catch(() => ({}));
    const notes = cleanNotes(rawNotes);
    // Observação livre do operador (campo "Nova observação"), separada do motivo: nada se perde ao finalizar.
    const observation = cleanNotes(rawObservation)?.trim() || undefined;

    const operatorId = getOperatorId(c);

    if (!operatorId) {
      return c.json({ error: NOT_IDENTIFIED }, 401);
    }

    const ticket = await TicketModel.findById(id);
    if (!ticket) {
      return c.json({ error: "Senha não encontrada" }, 404);
    }

    const deny = await assertRoomOccupant(ticket, Number(operatorId), "Você precisa estar na sala deste atendimento para cancelar");
    if (deny) return c.json({ error: deny }, 403);

    const badStatus = guardStatus(c, ticket, ACTIVE_FROM, "cancel", Number(operatorId));
    if (badStatus) return badStatus;

    // Resolve o texto do motivo: motivo pré-cadastrado ou texto livre
    let cancelLabel = notes || 'Sem motivo';
    // Rótulo catalogado separado do texto livre: só ele pode ir para ticket_events.reason.
    let catalogReasonLabel: string | null = null;
    if (cancel_reason_id !== undefined && cancel_reason_id !== null && cancel_reason_id !== "") {
      const reasonId = Number(cancel_reason_id);
      if (!Number.isInteger(reasonId) || reasonId <= 0) {
        return c.json({ error: "Motivo de cancelamento inválido" }, 400);
      }
      // O motivo precisa ser do serviço da senha (catálogo atual) ou, por compatibilidade, da sala; e estar ativo
      const reason = (ticket.serviceId ? await db().serviceCancelReason.findFirst({ where: { id: reasonId, serviceId: ticket.serviceId as number, isActive: true } }) : null)
        ?? await db().roomCancelReason.findFirst({ where: { id: reasonId, roomId: ticket.roomId as number, isActive: true } });
      if (!reason) return c.json({ error: "Motivo de cancelamento inválido para este atendimento" }, 400);
      cancelLabel = reason.label;
      catalogReasonLabel = reason.label;
    }

    const operatorLabel = resolveOperatorName(c, operator_name) || await getOperatorName(Number(operatorId));
    const cancelEntry = buildNoteEntry(operatorLabel, `[CANCELADO]: ${cancelLabel}`);
    const entries = observation ? [buildNoteEntry(operatorLabel, observation), cancelEntry] : [cancelEntry];
    const previousNotes = ticket.notes || "";
    const newNotes = [previousNotes, ...entries].filter(Boolean).join("\n\n");

    // grava finishedAt para que apareça no histórico
    const updated = await TicketModel.updateStatusIf(id, ACTIVE_FROM, "cancelled", { finishedAt: new Date(), notes: newNotes }, { roomId: ticket.roomId });
    if (!updated) return invalidStatusResponse(c, "cancel", id, Number(operatorId));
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
    const { notes: rawNotes, operator_name } = await c.req.json().catch(() => ({}));
    const notes = cleanNotes(rawNotes);
    const operatorId = getOperatorId(c);

    if (!operatorId) {
      return c.json({ error: NOT_IDENTIFIED }, 401);
    }

    const ticket = await TicketModel.findById(id);
    if (!ticket) return c.json({ error: "Senha não encontrada" }, 404);

    const deny = await assertRoomOccupant(ticket, operatorId, "Você precisa estar na sala deste atendimento para encaminhá-lo");
    if (deny) return c.json({ error: deny }, 403);

    const badStatus = guardStatus(c, ticket, ACTIVE_FROM, "forward", operatorId);
    if (badStatus) return badStatus;

    // Encaminhar além da última etapa deixaria a senha presa: nesse caso o atendimento deve ser finalizado
    if (ticket.workflowId && (ticket.currentStep ?? 1) >= (await WorkflowModel.getMaxStep(ticket.workflowId))) {
      return c.json({ error: "Esta é a última etapa do fluxo: finalize o atendimento.", code: "LAST_WORKFLOW_STEP" }, 409);
    }

    const nextStep = ticket.workflowId ? (ticket.currentStep ?? 1) + 1 : (ticket.currentStep ?? 1);

    // Acumula as notas com cabeçalho do operador
    let notesToSave: string | null = ticket.notes || null;
    if (notes && notes.trim()) {
      const operatorLabel = resolveOperatorName(c, operator_name) || await getOperatorName(operatorId);
      const noteEntry = buildNoteEntry(operatorLabel, notes);
      const previousNotes = ticket.notes || "";
      notesToSave = previousNotes ? `${previousNotes}

${noteEntry}` : noteEntry;
    }

    const updated = await TicketModel.updateStatusIf(id, ACTIVE_FROM, "waiting", {
      finishedAt: new Date(),
      notes: notesToSave,
      currentStep: nextStep
    }, { roomId: ticket.roomId });
    if (!updated) return invalidStatusResponse(c, "forward", id, operatorId);
    await TicketEventRecorder.record({
      ticketId: id, eventType: "forwarded", roomId: ticket.roomId, operatorId,
      fromStatus: ticket.status, toStatus: "waiting", step: ticket.currentStep ?? 1,
    });

    await broadcastUpdate(null, { type: "ticket_next_step", ticket_id: id, operatorId });
    return c.json({ success: true });
  }

  /**
   * Motivos de finalização para o operador. Com `?ticketId=` (senha desta sala) ou `?serviceId=` vêm os do serviço da senha
   * atendida; se o serviço não tem nenhum cadastrado (ou nada foi informado), vêm os motivos antigos da sala.
   */
  static async getRoomCancelReasons(c: Context) {
    const roomId = Number(c.req.param("id"));
    let serviceId = Number(c.req.query("serviceId"));
    const ticketId = Number(c.req.query("ticketId"));
    if (Number.isInteger(ticketId) && ticketId > 0) {
      const ticket = await db().ticket.findFirst({ where: { id: ticketId, roomId }, select: { serviceId: true } });
      serviceId = Number(ticket?.serviceId);
    }
    if (Number.isInteger(serviceId) && serviceId > 0) {
      const byService = await db().serviceCancelReason.findMany({
        where: { serviceId, isActive: true },
        orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
        select: { id: true, label: true, sortOrder: true },
      });
      if (byService.length > 0) return c.json(byService);
    }
    const reasons = await db().roomCancelReason.findMany({
      where: { roomId, isActive: true },
      orderBy: { sortOrder: "asc" },
      select: { id: true, label: true, sortOrder: true }
    });
    return c.json(reasons);
  }
}
