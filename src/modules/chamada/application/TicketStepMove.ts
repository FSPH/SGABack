import { ACTIVE_TICKET_STATUSES } from "../domain/ticketStatus.ts";

/**
 * Regra pura da movimentação de etapa pelo admin (sem Prisma/Hono): decide se a senha pode andar
 * +1/-1 no fluxo e para onde. A senha NUNCA é finalizada por aqui.
 */

export type StepMoveDirection = "forward" | "back";
export type StepMoveEventType = "admin_skipped" | "admin_reverted";
export type StepMoveFailureCode =
  | "INVALID_TICKET_STATUS"
  | "STALE_STEP"
  | "NO_WORKFLOW"
  | "FIRST_WORKFLOW_STEP"
  | "LAST_WORKFLOW_STEP";

/** Status em que o admin pode mover a senha. */
export const MOVABLE_STATUSES: readonly string[] = ["waiting", ...ACTIVE_TICKET_STATUSES];

export interface StepMoveInput {
  direction: StepMoveDirection;
  /** Etapa que o admin viu na tela (proteção contra tela desatualizada). */
  fromStep: number;
  status: string;
  workflowId: number | null;
  currentStep: number | null;
  /** Última etapa do fluxo da senha. */
  maxStep: number;
}

export type StepMovePlan =
  | { ok: true; fromStep: number; toStep: number; eventType: StepMoveEventType }
  | { ok: false; code: StepMoveFailureCode };

export const isMovableStatus = (status: string) => MOVABLE_STATUSES.includes(status);

/** Etapas vizinhas dentro de [1, maxStep]; null quando não há. */
export function neighborSteps(currentStep: number, maxStep: number): { prev: number | null; next: number | null } {
  return {
    prev: currentStep > 1 ? currentStep - 1 : null,
    next: currentStep < maxStep ? currentStep + 1 : null,
  };
}

export function planStepMove(input: StepMoveInput): StepMovePlan {
  if (!isMovableStatus(input.status)) return { ok: false, code: "INVALID_TICKET_STATUS" };
  if (input.workflowId === null) return { ok: false, code: "NO_WORKFLOW" };
  const current = input.currentStep ?? 1;
  if (current !== input.fromStep) return { ok: false, code: "STALE_STEP" };

  const { prev, next } = neighborSteps(current, input.maxStep);
  if (input.direction === "forward") {
    return next === null
      ? { ok: false, code: "LAST_WORKFLOW_STEP" }
      : { ok: true, fromStep: current, toStep: next, eventType: "admin_skipped" };
  }
  return prev === null
    ? { ok: false, code: "FIRST_WORKFLOW_STEP" }
    : { ok: true, fromStep: current, toStep: prev, eventType: "admin_reverted" };
}

/** Etapa do fluxo com as salas vinculadas (já reduzidas ao necessário para a regra). */
export interface WorkflowStepInfo {
  stepOrder: number;
  name: string | null;
  rooms: Array<{ isActive: boolean; serviceIds: number[] }>;
}

/** Última etapa do fluxo (1 quando o fluxo não tem etapas, como `WorkflowModel.getMaxStep`). */
export function maxStepOf(steps: WorkflowStepInfo[]): number {
  return steps.reduce((max, s) => Math.max(max, s.stepOrder), 1);
}

export function stepNameOf(steps: WorkflowStepInfo[], step: number): string {
  return steps.find((s) => s.stepOrder === step && s.name)?.name ?? `Etapa ${step}`;
}

/** Alcançável: a etapa tem ao menos uma sala ATIVA que atende o serviço da senha. */
export function isStepReachable(steps: WorkflowStepInfo[], step: number, serviceId: number): boolean {
  return steps.some((s) => s.stepOrder === step && s.rooms.some((r) => r.isActive && r.serviceIds.includes(serviceId)));
}

/**
 * O totem pode emitir senha do serviço: sem fluxo, basta uma sala ATIVA vinculada direto ao serviço; com fluxo ativo,
 * a 1ª etapa precisa ser alcançável (mesma regra de `isStepReachable`). `workflowSteps` null = serviço sem fluxo ativo.
 */
export function isServiceIssuable(
  serviceId: number, hasActiveDirectRoom: boolean, workflowSteps: WorkflowStepInfo[] | null,
): boolean {
  return workflowSteps === null ? hasActiveDirectRoom : isStepReachable(workflowSteps, 1, serviceId);
}

