import { describe, it, expect } from "vitest";
import {
  isMovableStatus, isServiceIssuable, isStepReachable, maxStepOf, neighborSteps, planStepMove, stepNameOf,
  type StepMoveInput, type WorkflowStepInfo,
} from "./TicketStepMove.ts";

const base: StepMoveInput = { direction: "forward", fromStep: 2, status: "waiting", workflowId: 1, currentStep: 2, maxStep: 3 };

describe("planStepMove", () => {
  it("forward => admin_skipped para etapa+1", () => {
    expect(planStepMove(base)).toEqual({ ok: true, fromStep: 2, toStep: 3, eventType: "admin_skipped" });
  });
  it("back => admin_reverted para etapa-1", () => {
    expect(planStepMove({ ...base, direction: "back" })).toEqual({ ok: true, fromStep: 2, toStep: 1, eventType: "admin_reverted" });
  });
  it.each(["waiting", "called", "in_service", "paused"])("status %s é elegível", (status) => {
    expect(planStepMove({ ...base, status })).toMatchObject({ ok: true });
  });
  it.each(["finished", "absent", "cancelled", "lost", "unfit"])("status %s => INVALID_TICKET_STATUS", (status) => {
    expect(planStepMove({ ...base, status })).toEqual({ ok: false, code: "INVALID_TICKET_STATUS" });
  });
  it("sem fluxo => NO_WORKFLOW", () => {
    expect(planStepMove({ ...base, workflowId: null })).toEqual({ ok: false, code: "NO_WORKFLOW" });
  });
  it("from_step diferente da etapa atual => STALE_STEP; currentStep null vale 1", () => {
    expect(planStepMove({ ...base, fromStep: 1 })).toEqual({ ok: false, code: "STALE_STEP" });
    expect(planStepMove({ ...base, currentStep: null, fromStep: 1 })).toMatchObject({ ok: true, toStep: 2 });
  });
  it("limites: última etapa não avança, primeira não volta", () => {
    expect(planStepMove({ ...base, currentStep: 3, fromStep: 3 })).toEqual({ ok: false, code: "LAST_WORKFLOW_STEP" });
    expect(planStepMove({ ...base, currentStep: 1, fromStep: 1, direction: "back" })).toEqual({ ok: false, code: "FIRST_WORKFLOW_STEP" });
  });
});

describe("neighborSteps / helpers de etapa", () => {
  it("neighborSteps respeita [1, max]", () => {
    expect(neighborSteps(1, 3)).toEqual({ prev: null, next: 2 });
    expect(neighborSteps(3, 3)).toEqual({ prev: 2, next: null });
    expect(neighborSteps(1, 1)).toEqual({ prev: null, next: null });
  });
  it("isMovableStatus", () => {
    expect(isMovableStatus("paused")).toBe(true);
    expect(isMovableStatus("finished")).toBe(false);
  });
  const steps: WorkflowStepInfo[] = [
    { stepOrder: 1, name: "Triagem", rooms: [{ isActive: true, serviceIds: [10] }] },
    { stepOrder: 2, name: null, rooms: [{ isActive: false, serviceIds: [10] }, { isActive: true, serviceIds: [11] }] },
  ];
  it("maxStepOf / stepNameOf", () => {
    expect(maxStepOf(steps)).toBe(2);
    expect(maxStepOf([])).toBe(1);
    expect(stepNameOf(steps, 1)).toBe("Triagem");
    expect(stepNameOf(steps, 2)).toBe("Etapa 2");
  });
  it("isStepReachable exige sala ativa que atenda o serviço", () => {
    expect(isStepReachable(steps, 1, 10)).toBe(true);
    expect(isStepReachable(steps, 2, 10)).toBe(false);
    expect(isStepReachable(steps, 2, 11)).toBe(true);
    expect(isStepReachable(steps, 9, 10)).toBe(false);
  });
});

describe("isServiceIssuable (totem)", () => {
  it("sem fluxo: depende só de haver sala ativa vinculada direto ao serviço", () => {
    expect(isServiceIssuable(10, true, null)).toBe(true);
    expect(isServiceIssuable(10, false, null)).toBe(false);
  });

  it("com fluxo: a 1ª etapa precisa ter sala ativa que atenda o serviço (sala direta não importa)", () => {
    const flow: WorkflowStepInfo[] = [
      { stepOrder: 1, name: "Triagem", rooms: [{ isActive: true, serviceIds: [10] }, { isActive: false, serviceIds: [11] }] },
      { stepOrder: 2, name: "Coleta", rooms: [{ isActive: true, serviceIds: [11] }] },
    ];
    expect(isServiceIssuable(10, false, flow)).toBe(true);
    expect(isServiceIssuable(11, true, flow)).toBe(false); // só a 2ª etapa tem sala ativa para o 11
    expect(isServiceIssuable(10, true, [])).toBe(false); // fluxo ativo sem etapas: não há para onde emitir
  });
});

