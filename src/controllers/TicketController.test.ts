import { describe, it, expect, vi, beforeEach } from "vitest";

const recorder = { record: vi.fn(async () => {}) };
const broadcastUpdate = vi.fn();
const ticketModel = { create: vi.fn(), countByServiceToday: vi.fn() };
const prismaMock: any = {
  service: { findUnique: vi.fn() },
  workflow: { findFirst: vi.fn() },
};

vi.mock("../services/TicketEventRecorder.ts", () => ({ TicketEventRecorder: recorder }));
vi.mock("../lib/websocket", () => ({ broadcastUpdate }));
vi.mock("../models/Ticket", () => ({ TicketModel: ticketModel }));
vi.mock("../lib/prisma.ts", () => ({ db: () => prismaMock }));

const { TicketController } = await import("./TicketController.ts");

const ctx = (body: unknown) => ({ req: { json: async () => body }, json: (b: unknown, s = 200) => ({ body: b, status: s }) }) as any;

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.service.findUnique.mockResolvedValue({ prefix: "A" });
  prismaMock.workflow.findFirst.mockResolvedValue(null);
  ticketModel.countByServiceToday.mockResolvedValue(0);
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
