import { describe, it, expect, vi, beforeEach } from "vitest";

const recorder = { record: vi.fn(async () => {}) };
const broadcastUpdate = vi.fn();
const ticketModel: any = { create: vi.fn(), countByServiceToday: vi.fn() };
const prismaMock: any = {
  service: { findUnique: vi.fn() },
  totem: { findUnique: vi.fn() },
  unit: { findUnique: vi.fn() },
  priorityType: { findUnique: vi.fn() },
  workflow: { findFirst: vi.fn() },
  $executeRaw: vi.fn(),
  $transaction: vi.fn(async (cb: (tx: any) => any) => cb(prismaMock)),
};

vi.mock("../../application/TicketEventRecorder.ts", () => ({ TicketEventRecorder: recorder }));
vi.mock("../../infra/realtime/websocket", () => ({ broadcastUpdate }));
vi.mock("../../infra/Ticket", () => ({ TicketModel: ticketModel }));
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));

const { TicketController } = await import("./TicketController.ts");

const ctx = (body: unknown) => ({ req: { json: async () => body }, json: (b: unknown, s = 200) => ({ body: b, status: s }) }) as any;

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.service.findUnique.mockResolvedValue({ prefix: "A", name: "Doação", isActive: true, unitId: null });
  prismaMock.priorityType.findUnique.mockResolvedValue({ isActive: true });
  prismaMock.unit.findUnique.mockResolvedValue({ isActive: true });
  prismaMock.totem.findUnique.mockResolvedValue({ isActive: true, unitId: 2 });
  prismaMock.workflow.findFirst.mockResolvedValue(null);
  ticketModel.countByServiceToday.mockResolvedValue(0);
});

describe("TicketController.getById: contrato público", () => {
  it("não expõe empresaOperadoraId nem dado interno (notes, operador, cliente)", async () => {
    const ticketRow = {
      id: 8, empresaOperadoraId: 7, ticketNumber: "A008", status: "finished", serviceId: 1, workflowId: null, currentStep: null, unitId: 2,
      isPriority: false, priorityType: null, createdAt: new Date(), calledAt: null, notes: "n", operatorId: 4, customerName: "Maria",
      service: { name: "S", color: "#fff", empresaOperadoraId: 7 }, room: null, unit: { name: "U", empresaOperadoraId: 7 },
    };
    ticketModel.findById = vi.fn().mockResolvedValue(ticketRow);
    prismaMock.priorityType.findMany = vi.fn().mockResolvedValue([]);
    prismaMock.ticket = { findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(0), findFirst: vi.fn().mockResolvedValue(null) };
    const c: any = { req: { param: () => "8" }, json: (b: unknown, s = 200) => ({ body: b, status: s }) };
    const res: any = await TicketController.getById(c);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toMatch(/empresaOperadoraId|notes|operatorId|customerName|Maria/);
    expect(res.body).toMatchObject({ id: 8, ticket_number: "A008", service_name: "S" });
  });
});

describe("TicketController.create: totem desativado", () => {
  it("totem inativo => 403 e nenhuma senha; inexistente => 404; ativo segue", async () => {
    prismaMock.totem.findUnique.mockResolvedValue({ isActive: false, unitId: 1 });
    let res: any = await TicketController.create(ctx({ service_id: 1, unit_id: 1, totem_id: 5 }));
    expect(res.status).toBe(403);
    expect(ticketModel.create).not.toHaveBeenCalled();
    prismaMock.totem.findUnique.mockResolvedValue(null);
    res = await TicketController.create(ctx({ service_id: 1, unit_id: 1, totem_id: 5 }));
    expect(res.status).toBe(404);
    prismaMock.totem.findUnique.mockResolvedValue({ isActive: true, unitId: 1 });
    ticketModel.create.mockResolvedValue({ id: 1, ticketNumber: "A001", currentStep: null, customerName: null });
    res = await TicketController.create(ctx({ service_id: 1, unit_id: 1, totem_id: 5 }));
    expect(res.status).toBe(200);
  });
});

describe("TicketController.create registra o evento 'created'", () => {
  it("grava created (sem nome do cliente) depois de criar o ticket", async () => {
    ticketModel.create.mockResolvedValue({ id: 11, ticketNumber: "A001", currentStep: null, customerName: "Fulano" });
    const res: any = await TicketController.create(ctx({ service_id: 1, unit_id: 1, customer_name: "Fulano" }));
    expect(res.status).toBe(200);
    expect(recorder.record).toHaveBeenCalledWith({ ticketId: 11, eventType: "created", toStatus: "waiting", step: null });
    expect(JSON.stringify(recorder.record.mock.calls)).not.toContain("Fulano");
    expect(ticketModel.create.mock.invocationCallOrder[0]).toBeLessThan(recorder.record.mock.invocationCallOrder[0]);
  });

  it("serviço inexistente (404) não registra evento", async () => {
    prismaMock.service.findUnique.mockResolvedValue(null);
    const res: any = await TicketController.create(ctx({ service_id: 1, unit_id: 1 }));
    expect(res.status).toBe(404);
    expect(recorder.record).not.toHaveBeenCalled();
  });
});

describe("TicketController.create: regressão do contrato HTTP (via TicketService)", () => {
  it("número prefixo+contagem+1 (3 dígitos) com sufixo P e payload idêntico ao anterior, criado sob lock na transação", async () => {
    ticketModel.countByServiceToday.mockResolvedValue(4);
    prismaMock.workflow.findFirst.mockResolvedValue({ id: 7 });
    ticketModel.create.mockImplementation(async (data: any) => ({ id: 20, ...data }));
    const res: any = await TicketController.create(
      ctx({ service_id: 3, unit_id: 2, is_priority: 1, priority_type: "elderly", totem_id: "9", customer_name: "Maria" }),
    );
    expect(res.status).toBe(200);
    expect(ticketModel.create).toHaveBeenCalledWith(
      {
        ticketNumber: "A005P", serviceId: 3, unitId: 2, isPriority: true, priorityType: "elderly", status: "waiting",
        workflowId: 7, currentStep: 1, totemId: 9, customerName: "Maria",
      },
      prismaMock,
    );
    expect(res.body.ticket).toMatchObject({ id: 20, ticketNumber: "A005P", ticket_number: "A005P" });
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(prismaMock.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(ticketModel.countByServiceToday.mock.invocationCallOrder[0]);
    expect(broadcastUpdate).toHaveBeenCalledWith(null, { type: "ticket_created", ticket: expect.objectContaining({ id: 20 }) });
  });

  it("senha normal sem sufixo e sem workflow", async () => {
    ticketModel.create.mockImplementation(async (data: any) => ({ id: 21, ...data }));
    const res: any = await TicketController.create(ctx({ service_id: 1, unit_id: 1 }));
    expect(res.body.ticket.ticket_number).toBe("A001");
    // contrato público: nada interno na resposta (empresa, cliente, notas, workflow)
    expect(Object.keys(res.body.ticket).sort()).toEqual(["createdAt", "id", "status", "ticketNumber", "ticket_number"]);
    expect(ticketModel.create.mock.calls[0][0]).toMatchObject({ isPriority: false, priorityType: null, workflowId: null, currentStep: null, totemId: null });
  });

  it("falha inesperada vira 500 com mensagem genérica (sem vazar error.message)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    ticketModel.countByServiceToday.mockRejectedValue(new Error("db off"));
    const res: any = await TicketController.create(ctx({ service_id: 1, unit_id: 1 }));
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain("db off");
  });
});

describe("TicketController.create: validação do corpo público", () => {
  const post = (body: unknown) => TicketController.create(ctx(body)) as Promise<any>;
  const okBody = { service_id: 1, unit_id: 1 };

  it.each([
    ["service_id inválido", { ...okBody, service_id: "abc" }],
    ["service_id negativo", { ...okBody, service_id: -1 }],
    ["unit_id ausente", { service_id: 1 }],
    ["unit_id decimal", { ...okBody, unit_id: 1.5 }],
    ["totem_id inválido", { ...okBody, totem_id: "x" }],
    ["customer_name não string", { ...okBody, customer_name: { a: 1 } }],
    ["customer_name > 120", { ...okBody, customer_name: "a".repeat(121) }],
    ["priority_type scheduled", { ...okBody, is_priority: true, priority_type: "scheduled" }],
    ["priority_type não string", { ...okBody, priority_type: 7 }],
    ["priority_type longo", { ...okBody, priority_type: "x".repeat(41) }],
    ["priority_type com is_priority falso", { ...okBody, is_priority: false, priority_type: "elderly" }],
    ["corpo não objeto", [1]],
    ["corpo nulo", null],
  ])("400 e nada criado: %s", async (_n, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(ticketModel.create).not.toHaveBeenCalled();
  });

  it("priority_type inexistente ou inativo => 400", async () => {
    prismaMock.priorityType.findUnique.mockResolvedValue(null);
    expect((await post({ ...okBody, is_priority: true, priority_type: "nope" })).status).toBe(400);
    prismaMock.priorityType.findUnique.mockResolvedValue({ isActive: false });
    expect((await post({ ...okBody, is_priority: true, priority_type: "elderly" })).status).toBe(400);
    expect(ticketModel.create).not.toHaveBeenCalled();
  });

  it("serviço inativo ou de outra unidade => 400", async () => {
    prismaMock.service.findUnique.mockResolvedValue({ prefix: "A", name: "x", isActive: false, unitId: null });
    expect((await post(okBody)).status).toBe(400);
    prismaMock.service.findUnique.mockResolvedValue({ prefix: "A", name: "x", isActive: true, unitId: 2 });
    expect((await post(okBody)).status).toBe(400);
    expect(ticketModel.create).not.toHaveBeenCalled();
  });

  it("payload do totem (prioridade válida) é aceito; priority_type deriva is_priority; nome é aparado", async () => {
    ticketModel.create.mockImplementation(async (data: any) => ({ id: 30, ...data }));
    prismaMock.service.findUnique.mockResolvedValue({ prefix: "A", name: "x", isActive: true, unitId: 1 });
    const res = await post({ service_id: 1, unit_id: 1, priority_type: "elderly", customer_name: "  Ana  " });
    expect(res.status).toBe(200);
    expect(ticketModel.create.mock.calls[0][0]).toMatchObject({ isPriority: true, priorityType: "elderly", customerName: "Ana" });
  });
});
