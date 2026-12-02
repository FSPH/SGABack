import { db } from "../../../platform/db/prisma.ts";
import { getStartOfToday } from "../domain/dateUtils.ts";
import { OperatorDirectoryModel } from "../infra/OperatorDirectory.ts";
import type { ActiveTicketDTO, MoveTicketResponse, StepRef } from "../domain/types.ts";
import {
  MOVABLE_STATUSES, isMovableStatus, isStepReachable, maxStepOf, neighborSteps, planStepMove, stepNameOf,
  type StepMoveDirection, type StepMoveFailureCode, type WorkflowStepInfo,
} from "./TicketStepMove.ts";

/**
 * Caso de uso: o admin move a senha ±1 etapa do fluxo sem passar pelo painel do operador.
 * A regra de negócio fica em TicketStepMove (pura); aqui só orquestração e persistência.
 */

export type MoveFailureCode = StepMoveFailureCode | "TICKET_NOT_FOUND" | "TARGET_STEP_UNREACHABLE";

export interface MoveTicketCommand {
  ticketId: number;
  adminId: number;
  /** Nome do usuário autenticado (barramento), para o diretório de operadores. */
  adminName?: string;
  direction: StepMoveDirection;
  fromStep: number;
  reason: string;
}

export type MoveTicketResult =
  | { ok: true; response: MoveTicketResponse }
  | { ok: false; code: MoveFailureCode };

const STATUS_BY_CODE: Record<MoveFailureCode, 404 | 409 | 422> = {
  TICKET_NOT_FOUND: 404,
  INVALID_TICKET_STATUS: 409,
  STALE_STEP: 409,
  NO_WORKFLOW: 409,
  FIRST_WORKFLOW_STEP: 409,
  LAST_WORKFLOW_STEP: 409,
  TARGET_STEP_UNREACHABLE: 422,
};

const MESSAGE_BY_CODE: Record<MoveFailureCode, string> = {
  TICKET_NOT_FOUND: "Senha não encontrada",
  INVALID_TICKET_STATUS: "A senha não está em um status que permita mover de etapa",
  STALE_STEP: "A senha já mudou de etapa: atualize a tela e tente novamente",
  NO_WORKFLOW: "A senha não pertence a um fluxo com etapas",
  FIRST_WORKFLOW_STEP: "A senha já está na primeira etapa do fluxo",
  LAST_WORKFLOW_STEP: "A senha já está na última etapa do fluxo",
  TARGET_STEP_UNREACHABLE: "A etapa de destino não tem sala ativa que atenda o serviço desta senha",
};

export const moveFailureHttp = (code: MoveFailureCode) => ({ status: STATUS_BY_CODE[code], error: MESSAGE_BY_CODE[code] });

/** Aborta a transação (rollback) quando a condição do UPDATE não casa mais. */
class ConditionLostError extends Error {}

/** Etapas dos fluxos em 1 query (sem N+1): estrutura reduzida ao que a regra precisa. */
async function loadWorkflowSteps(workflowIds: number[]): Promise<Map<number, WorkflowStepInfo[]>> {
  const out = new Map<number, WorkflowStepInfo[]>();
  if (workflowIds.length === 0) return out;
  const rows = await db().workflowStep.findMany({
    where: { workflowId: { in: workflowIds } },
    orderBy: { stepOrder: "asc" },
    select: {
      workflowId: true,
      stepOrder: true,
      name: true,
      workflowStepRooms: { select: { room: { select: { isActive: true, serviceRooms: { select: { serviceId: true } } } } } },
    },
  });
  for (const r of rows as any[]) {
    const list = out.get(r.workflowId) ?? [];
    list.push({
      stepOrder: r.stepOrder,
      name: r.name ?? null,
      rooms: (r.workflowStepRooms ?? []).map((w: any) => ({
        isActive: !!w.room?.isActive,
        serviceIds: (w.room?.serviceRooms ?? []).map((sr: { serviceId: number }) => sr.serviceId),
      })),
    });
    out.set(r.workflowId, list);
  }
  return out;
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export class TicketStepAdminService {
  /** Senhas ativas de hoje da unidade, com as etapas vizinhas alcançáveis (prev/next). */
  static async listActive(unitId: number): Promise<ActiveTicketDTO[]> {
    const tickets: any[] = await db().ticket.findMany({
      where: { unitId, createdAt: { gte: getStartOfToday() }, status: { in: [...MOVABLE_STATUSES] } },
      orderBy: { createdAt: "asc" },
      take: 2000,
      include: { service: { select: { name: true, color: true } }, room: { select: { name: true } }, workflow: { select: { name: true } } },
    });

    const workflowIds = [...new Set(tickets.map((t) => t.workflowId).filter((id): id is number => typeof id === "number"))];
    const operatorIds = tickets.map((t) => t.operatorId).filter((id): id is number => typeof id === "number");
    const [stepsByWorkflow, operatorNames] = await Promise.all([
      loadWorkflowSteps(workflowIds),
      OperatorDirectoryModel.findNames(operatorIds),
    ]);

    return tickets.map((t) => {
      const steps = t.workflowId != null ? stepsByWorkflow.get(t.workflowId) ?? [] : null;
      const current: number | null = t.currentStep ?? null;
      let prev: StepRef | null = null;
      let next: StepRef | null = null;
      if (steps && current !== null) {
        const n = neighborSteps(current, maxStepOf(steps));
        const ref = (step: number | null): StepRef | null =>
          step !== null && isStepReachable(steps, step, t.serviceId) ? { step, name: stepNameOf(steps, step) } : null;
        prev = ref(n.prev);
        next = ref(n.next);
      }
      return {
        id: t.id,
        ticket_number: t.ticketNumber,
        status: t.status,
        service_id: t.serviceId,
        service_name: t.service?.name ?? "Serviço removido",
        color: t.service?.color ?? null,
        unit_id: t.unitId,
        room_id: t.roomId ?? null,
        room_name: t.room?.name ?? null,
        operator_id: t.operatorId ?? null,
        operator_name: t.operatorId != null ? operatorNames.get(t.operatorId) ?? `Operador #${t.operatorId}` : null,
        workflow_id: t.workflowId ?? null,
        workflow_name: t.workflow?.name ?? null,
        current_step: current,
        current_step_name: steps && current !== null ? stepNameOf(steps, current) : null,
        prev_step: prev,
        next_step: next,
        is_priority: t.isPriority ? 1 : 0,
        priority_type: t.priorityType ?? null,
        created_at: iso(t.createdAt),
        called_at: iso(t.calledAt),
        started_at: iso(t.startedAt),
        paused_at: iso(t.pausedAt),
      };
    });
  }

  /** Move a senha ±1 etapa: UPDATE condicional + evento na mesma transação. Não finaliza a senha. */
  static async move(cmd: MoveTicketCommand): Promise<MoveTicketResult> {
    const prisma = db();
    const ticket = await prisma.ticket.findUnique({
      where: { id: cmd.ticketId },
      select: { id: true, unitId: true, serviceId: true, status: true, workflowId: true, currentStep: true, roomId: true },
    });
    if (!ticket) return { ok: false, code: "TICKET_NOT_FOUND" };

    const steps = ticket.workflowId != null ? (await loadWorkflowSteps([ticket.workflowId])).get(ticket.workflowId) ?? [] : [];
    const plan = planStepMove({
      direction: cmd.direction,
      fromStep: cmd.fromStep,
      status: ticket.status,
      workflowId: ticket.workflowId ?? null,
      currentStep: ticket.currentStep,
      maxStep: maxStepOf(steps),
    });
    if ("code" in plan) return { ok: false, code: plan.code };
    if (!isStepReachable(steps, plan.toStep, ticket.serviceId)) return { ok: false, code: "TARGET_STEP_UNREACHABLE" };

    try {
      await prisma.$transaction(async (tx: any) => {
        const res = await tx.ticket.updateMany({
          // status exato lido: garante que from_status do evento seja o status realmente deixado
          // etapa 1 também cobre senhas legadas com currentStep NULL (a regra trata NULL como 1)
          where: {
            id: ticket.id, unitId: ticket.unitId, status: ticket.status,
            ...(plan.fromStep === 1 ? { OR: [{ currentStep: 1 }, { currentStep: null }] } : { currentStep: plan.fromStep }),
          },
          data: { status: "waiting", currentStep: plan.toStep, finishedAt: null, startedAt: null, pausedAt: null },
        });
        if (res.count !== 1) throw new ConditionLostError();
        await tx.ticketEvent.create({
          data: {
            ticketId: ticket.id,
            eventType: plan.eventType,
            occurredAt: new Date(),
            roomId: ticket.roomId ?? null,
            operatorId: cmd.adminId,
            fromStatus: ticket.status,
            toStatus: "waiting",
            step: plan.fromStep,
            reason: cmd.reason.slice(0, 120),
          },
        });
      });
    } catch (e) {
      if (!(e instanceof ConditionLostError)) throw e;
      return { ok: false, code: await TicketStepAdminService.diagnoseConflict(ticket.id, plan.fromStep) };
    }

    // Best-effort, fora da transação: nunca derruba a movimentação já confirmada.
    await OperatorDirectoryModel.remember(cmd.adminId, cmd.adminName);

    return {
      ok: true,
      response: {
        success: true,
        ticket_id: ticket.id,
        from_step: plan.fromStep,
        to_step: plan.toStep,
        to_step_name: stepNameOf(steps, plan.toStep),
        from_status: ticket.status,
        to_status: "waiting",
      },
    };
  }

  /** Re-lê a senha para dizer por que o UPDATE condicional não casou. */
  private static async diagnoseConflict(ticketId: number, fromStep: number): Promise<MoveFailureCode> {
    const now = await db().ticket.findUnique({ where: { id: ticketId }, select: { status: true, currentStep: true } });
    if (!now) return "TICKET_NOT_FOUND";
    if (!isMovableStatus(now.status)) return "INVALID_TICKET_STATUS";
    return (now.currentStep ?? 1) !== fromStep ? "STALE_STEP" : "INVALID_TICKET_STATUS";
  }
}
