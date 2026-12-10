import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPrismaMock } from "../../../test/prismaMock.ts";

const dbMock = createPrismaMock();
vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => dbMock }));

const { TicketStepAdminService, moveFailureHttp } = await import("./TicketStepAdminService.ts");

const room = (isActive: boolean, serviceIds: number[]) => ({ room: { isActive, serviceRooms: serviceIds.map((serviceId) => ({ serviceId })) } });
const stepRows = [
  { workflowId: 1, stepOrder: 1, name: "Triagem", workflowStepRooms: [room(true, [10])] },
  { workflowId: 1, stepOrder: 2, name: "Coleta", workflowStepRooms: [room(true, [10])] },
  { workflowId: 1, stepOrder: 3, name: null, workflowStepRooms: [room(false, [10])] },
];
const ticket = (over: Record<string, unknown> = {}) => ({
  id: 5, unitId: 1, serviceId: 10, status: "in_service", workflowId: 1, currentStep: 2, roomId: 3, ...over,
});
const cmd = { ticketId: 5, adminId: 99, adminName: "Admin Fulano", direction: "forward" as const, fromStep: 2, reason: "cliente pediu" };

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.workflowStep = { findMany: vi.fn().mockResolvedValue(stepRows) };
  dbMock.operatorDirectory = { upsert: vi.fn().mockResolvedValue({}), findMany: vi.fn().mockResolvedValue([]), findUnique: vi.fn() };
  dbMock.ticket.findUnique.mockResolvedValue(ticket());
  dbMock.ticket.updateMany.mockResolvedValue({ count: 1 });
  dbMock.ticketEvent.create.mockResolvedValue({});
});
afterEach(() => vi.restoreAllMocks());

describe("TicketStepAdminService.move", () => {
  it("back: volta 1 etapa, zera finishedAt/startedAt/pausedAt, grava admin_reverted e registra o nome", async () => {
    const r = await TicketStepAdminService.move({ ...cmd, direction: "back" });
    expect(r).toEqual({
      ok: true,
      response: { success: true, ticket_id: 5, from_step: 2, to_step: 1, to_step_name: "Triagem", from_status: "in_service", to_status: "waiting" },
    });
    expect(dbMock.ticket.updateMany).toHaveBeenCalledWith({
      where: { id: 5, unitId: 1, status: "in_service", currentStep: 2 },
      data: { status: "waiting", currentStep: 1, finishedAt: null, startedAt: null, pausedAt: null },
    });
    expect(dbMock.ticketEvent.create.mock.calls[0][0].data).toMatchObject({
      ticketId: 5, eventType: "admin_reverted", roomId: 3, operatorId: 99, fromStatus: "in_service", toStatus: "waiting", step: 2, reason: "cliente pediu",
    });
    expect(dbMock.operatorDirectory.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { empresaOperadoraId_operatorId: { empresaOperadoraId: 1, operatorId: 99 } } }));
  });

  it("etapa de origem 1 também casa senhas legadas com currentStep NULL", async () => {
    dbMock.ticket.findUnique.mockResolvedValue(ticket({ status: "waiting", currentStep: null, roomId: null }));
    const r = await TicketStepAdminService.move({ ...cmd, direction: "forward", fromStep: 1 });
    expect(r).toMatchObject({ ok: true });
    const where = dbMock.ticket.updateMany.mock.calls[0][0].where;
    expect(where.OR).toEqual([{ currentStep: 1 }, { currentStep: null }]);
    expect(where).not.toHaveProperty("currentStep");
  });

  it("forward para etapa sem sala ativa => TARGET_STEP_UNREACHABLE (nada gravado)", async () => {
    expect(await TicketStepAdminService.move(cmd)).toEqual({ ok: false, code: "TARGET_STEP_UNREACHABLE" });
    expect(dbMock.ticket.updateMany).not.toHaveBeenCalled();
    expect(dbMock.ticketEvent.create).not.toHaveBeenCalled();
  });

  it("forward com alvo alcançável grava admin_skipped com a etapa de origem", async () => {
    dbMock.ticket.findUnique.mockResolvedValue(ticket({ currentStep: 1, status: "waiting", roomId: null }));
    const r = await TicketStepAdminService.move({ ...cmd, fromStep: 1 });
    expect(r).toMatchObject({ ok: true, response: { to_step: 2, to_step_name: "Coleta", from_status: "waiting" } });
    expect(dbMock.ticketEvent.create.mock.calls[0][0].data).toMatchObject({ eventType: "admin_skipped", step: 1, roomId: null });
  });

  it("senha inexistente => TICKET_NOT_FOUND", async () => {
    dbMock.ticket.findUnique.mockResolvedValue(null);
    expect(await TicketStepAdminService.move(cmd)).toEqual({ ok: false, code: "TICKET_NOT_FOUND" });
  });

  it.each([
    [{ status: "finished" }, "INVALID_TICKET_STATUS"],
    [{ workflowId: null }, "NO_WORKFLOW"],
    [{ currentStep: 3 }, "STALE_STEP"],
  ])("regra pura rejeita %j => %s, sem escrita", async (over, code) => {
    dbMock.ticket.findUnique.mockResolvedValue(ticket(over));
    expect(await TicketStepAdminService.move(cmd)).toEqual({ ok: false, code });
    expect(dbMock.ticket.updateMany).not.toHaveBeenCalled();
    expect(dbMock.ticketEvent.create).not.toHaveBeenCalled();
  });

  it("limites: primeira e última etapa", async () => {
    dbMock.ticket.findUnique.mockResolvedValue(ticket({ currentStep: 1 }));
    expect(await TicketStepAdminService.move({ ...cmd, direction: "back", fromStep: 1 })).toEqual({ ok: false, code: "FIRST_WORKFLOW_STEP" });
    dbMock.ticket.findUnique.mockResolvedValue(ticket({ currentStep: 3 }));
    expect(await TicketStepAdminService.move({ ...cmd, fromStep: 3 })).toEqual({ ok: false, code: "LAST_WORKFLOW_STEP" });
  });

  it("corrida: count 0 e senha encerrada => INVALID_TICKET_STATUS, sem evento nem registro de nome", async () => {
    dbMock.ticket.updateMany.mockResolvedValue({ count: 0 });
    dbMock.ticket.findUnique.mockResolvedValueOnce(ticket()).mockResolvedValueOnce({ status: "finished", currentStep: 2 });
    expect(await TicketStepAdminService.move({ ...cmd, direction: "back" })).toEqual({ ok: false, code: "INVALID_TICKET_STATUS" });
    expect(dbMock.ticketEvent.create).not.toHaveBeenCalled();
    expect(dbMock.operatorDirectory.upsert).not.toHaveBeenCalled();
  });

  it("corrida: etapa mudou => STALE_STEP; sumiu => TICKET_NOT_FOUND; outro status elegível => INVALID_TICKET_STATUS", async () => {
    dbMock.ticket.updateMany.mockResolvedValue({ count: 0 });
    dbMock.ticket.findUnique.mockResolvedValueOnce(ticket()).mockResolvedValueOnce({ status: "in_service", currentStep: 1 });
    expect(await TicketStepAdminService.move({ ...cmd, direction: "back" })).toMatchObject({ code: "STALE_STEP" });
    dbMock.ticket.findUnique.mockResolvedValueOnce(ticket()).mockResolvedValueOnce(null);
    expect(await TicketStepAdminService.move({ ...cmd, direction: "back" })).toMatchObject({ code: "TICKET_NOT_FOUND" });
    dbMock.ticket.findUnique.mockResolvedValueOnce(ticket()).mockResolvedValueOnce({ status: "paused", currentStep: 2 });
    expect(await TicketStepAdminService.move({ ...cmd, direction: "back" })).toMatchObject({ code: "INVALID_TICKET_STATUS" });
  });

  it("falha do ticketEvent.create dentro da transação propaga (rollback) e não registra o nome", async () => {
    dbMock.ticketEvent.create.mockRejectedValue(new Error("db down"));
    await expect(TicketStepAdminService.move({ ...cmd, direction: "back" })).rejects.toThrow("db down");
    expect(dbMock.operatorDirectory.upsert).not.toHaveBeenCalled();
  });

  it("UPDATE condicional e evento rodam DENTRO da mesma transação (tx), não no client externo", async () => {
    const tx = { ticket: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) }, ticketEvent: { create: vi.fn().mockResolvedValue({}) } };
    const outerUpdate = dbMock.ticket.updateMany;
    const outerCreate = dbMock.ticketEvent.create;
    const original = dbMock.$transaction;
    dbMock.$transaction = vi.fn(async (cb: (t: any) => any) => cb(tx));
    try {
      expect(await TicketStepAdminService.move({ ...cmd, direction: "back" })).toMatchObject({ ok: true });
    } finally {
      dbMock.$transaction = original;
    }
    expect(dbMock.$transaction).toBeDefined();
    expect(tx.ticket.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.ticketEvent.create).toHaveBeenCalledTimes(1);
    expect(outerUpdate).not.toHaveBeenCalled();
    expect(outerCreate).not.toHaveBeenCalled();
  });

  it("count 0 na transação aborta ANTES de criar o evento (nada de evento órfão)", async () => {
    const tx = { ticket: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) }, ticketEvent: { create: vi.fn() } };
    const original = dbMock.$transaction;
    dbMock.$transaction = vi.fn(async (cb: (t: any) => any) => cb(tx));
    dbMock.ticket.findUnique.mockResolvedValueOnce(ticket()).mockResolvedValueOnce({ status: "in_service", currentStep: 1 });
    try {
      expect(await TicketStepAdminService.move({ ...cmd, direction: "back" })).toEqual({ ok: false, code: "STALE_STEP" });
    } finally {
      dbMock.$transaction = original;
    }
    expect(tx.ticketEvent.create).not.toHaveBeenCalled();
  });

  it("falha de updateMany (erro de infra) propaga e não é mascarada como conflito", async () => {
    dbMock.ticket.updateMany.mockRejectedValue(new Error("deadlock"));
    await expect(TicketStepAdminService.move({ ...cmd, direction: "back" })).rejects.toThrow("deadlock");
    expect(dbMock.ticketEvent.create).not.toHaveBeenCalled();
  });

  it("falha ao registrar o nome do admin (best-effort) não derruba a movimentação já confirmada", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    dbMock.operatorDirectory.upsert.mockRejectedValue(new Error("dir down"));
    expect(await TicketStepAdminService.move({ ...cmd, direction: "back" })).toMatchObject({ ok: true });
    expect(dbMock.ticketEvent.create).toHaveBeenCalledTimes(1);
  });

  it("sem adminName não grava no diretório, mas move normalmente", async () => {
    const r = await TicketStepAdminService.move({ ...cmd, direction: "back", adminName: undefined });
    expect(r).toMatchObject({ ok: true });
    expect(dbMock.operatorDirectory.upsert).not.toHaveBeenCalled();
  });

  it("motivo é truncado em 120 caracteres no evento", async () => {
    await TicketStepAdminService.move({ ...cmd, direction: "back", reason: "y".repeat(300) });
    expect(dbMock.ticketEvent.create.mock.calls[0][0].data.reason).toHaveLength(120);
  });

  it("STALE_STEP tem precedência sobre TARGET_STEP_UNREACHABLE e INVALID_TICKET_STATUS sobre STALE_STEP", async () => {
    // from_step velho + alvo inalcançável: a tela desatualizada é o diagnóstico correto
    expect(await TicketStepAdminService.move({ ...cmd, fromStep: 1 })).toEqual({ ok: false, code: "STALE_STEP" });
    // status final + from_step velho: status vence
    dbMock.ticket.findUnique.mockResolvedValue(ticket({ status: "finished" }));
    expect(await TicketStepAdminService.move({ ...cmd, fromStep: 1 })).toEqual({ ok: false, code: "INVALID_TICKET_STATUS" });
  });

  it("fluxo sem etapas cadastradas (workflowId definido, 0 etapas): primeira=última, não move", async () => {
    dbMock.workflowStep.findMany.mockResolvedValue([]);
    dbMock.ticket.findUnique.mockResolvedValue(ticket({ currentStep: null }));
    expect(await TicketStepAdminService.move({ ...cmd, fromStep: 1 })).toEqual({ ok: false, code: "LAST_WORKFLOW_STEP" });
    expect(await TicketStepAdminService.move({ ...cmd, fromStep: 1, direction: "back" })).toEqual({ ok: false, code: "FIRST_WORKFLOW_STEP" });
    expect(dbMock.ticket.updateMany).not.toHaveBeenCalled();
  });

  it("moveFailureHttp mapeia status HTTP", () => {
    expect(moveFailureHttp("TICKET_NOT_FOUND").status).toBe(404);
    expect(moveFailureHttp("STALE_STEP").status).toBe(409);
    expect(moveFailureHttp("TARGET_STEP_UNREACHABLE").status).toBe(422);
  });
});

describe("TicketStepAdminService.listActive", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    id: 1, ticketNumber: "A001", status: "waiting", serviceId: 10, unitId: 1, roomId: null, operatorId: null, workflowId: 1, currentStep: 2,
    isPriority: true, priorityType: "idoso", createdAt: new Date("2026-10-19T13:00:00Z"), calledAt: null, startedAt: null, pausedAt: null,
    customerName: "Fulano", notes: "obs", service: { name: "Doação", color: "#f00" }, room: null, workflow: { name: "Fluxo" }, ...over,
  });

  it("monta o DTO snake_case, resolve prev/next alcançáveis em lote e não vaza customer_name/notes", async () => {
    dbMock.ticket.findMany.mockResolvedValue([
      row(),
      row({ id: 2, workflowId: null, currentStep: 1, workflow: null, operatorId: 7, roomId: 3, room: { name: "Guichê" }, service: null }),
    ]);
    dbMock.operatorDirectory.findMany.mockResolvedValue([{ operatorId: 7, name: "Maria" }]);
    const list = await TicketStepAdminService.listActive(1);

    expect(dbMock.workflowStep.findMany).toHaveBeenCalledTimes(1);
    expect(dbMock.ticket.findMany.mock.calls[0][0].where).toMatchObject({ unitId: 1, status: { in: ["waiting", "called", "in_service", "paused"] } });
    expect(list[0]).toMatchObject({
      id: 1, ticket_number: "A001", service_name: "Doação", color: "#f00", workflow_name: "Fluxo", current_step: 2, current_step_name: "Coleta",
      prev_step: { step: 1, name: "Triagem" }, next_step: null, is_priority: 1, created_at: "2026-10-19T13:00:00.000Z", called_at: null,
    });
    expect(list[1]).toMatchObject({
      service_name: "Serviço removido", color: null, workflow_id: null, current_step_name: null, prev_step: null, next_step: null,
      operator_id: 7, operator_name: "Maria", room_name: "Guichê",
    });
    expect(JSON.stringify(list)).not.toMatch(/customer|notes|Fulano/);
  });

  it("operador sem nome no diretório => fallback legível; sem senhas => lista vazia sem consultar etapas", async () => {
    dbMock.ticket.findMany.mockResolvedValue([row({ operatorId: 8, workflowId: null })]);
    expect((await TicketStepAdminService.listActive(1))[0].operator_name).toBe("Operador #8");
    dbMock.workflowStep.findMany.mockClear();
    dbMock.ticket.findMany.mockResolvedValue([]);
    expect(await TicketStepAdminService.listActive(1)).toEqual([]);
    expect(dbMock.workflowStep.findMany).not.toHaveBeenCalled();
  });

  it("filtra por unidade, só hoje e só status movíveis, ordenando por emissão", async () => {
    dbMock.ticket.findMany.mockResolvedValue([]);
    await TicketStepAdminService.listActive(4);
    const arg = dbMock.ticket.findMany.mock.calls[0][0];
    expect(arg.where.unitId).toBe(4);
    expect(arg.where.createdAt.gte).toBeInstanceOf(Date);
    expect(arg.where.status.in).not.toContain("finished");
    expect(arg.orderBy).toEqual({ createdAt: "asc" });
  });

  it("fluxo com currentStep null: sem prev/next/nome da etapa; vizinha inalcançável vira null", async () => {
    dbMock.ticket.findMany.mockResolvedValue([row({ currentStep: null }), row({ id: 2, currentStep: 2 })]);
    const [nullStep, mid] = await TicketStepAdminService.listActive(1);
    expect(nullStep).toMatchObject({ current_step: null, current_step_name: null, prev_step: null, next_step: null });
    // etapa 3 só tem sala inativa => next_step null, prev_step (etapa 1) alcançável
    expect(mid.next_step).toBeNull();
    expect(mid.prev_step).toEqual({ step: 1, name: "Triagem" });
  });

  it("vizinha sem sala que atenda o serviço da senha não é oferecida", async () => {
    dbMock.ticket.findMany.mockResolvedValue([row({ serviceId: 99, currentStep: 2 })]);
    const [t] = await TicketStepAdminService.listActive(1);
    expect(t.prev_step).toBeNull();
    expect(t.next_step).toBeNull();
  });

  it("senha na etapa 1 do fluxo: next_step alcançável", async () => {
    dbMock.ticket.findMany.mockResolvedValue([row({ currentStep: 1 })]);
    const [t] = await TicketStepAdminService.listActive(1);
    expect(t.prev_step).toBeNull();
    expect(t.next_step).toEqual({ step: 2, name: "Coleta" });
  });
});
