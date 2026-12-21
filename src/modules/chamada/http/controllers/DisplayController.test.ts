import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

const prisma = {
  displaySettings: { findUnique: vi.fn() },
  displayPanelRoom: { findMany: vi.fn() },
  ticket: { findFirst: vi.fn(), findMany: vi.fn() },
  serviceRoom: { findMany: vi.fn() },
  service: { findMany: vi.fn() },
  workflowStep: { findMany: vi.fn() },
  priorityType: { findMany: vi.fn() },
};

vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prisma }));
vi.mock("../../domain/dateUtils", () => ({ getStartOfToday: () => new Date("2026-01-01T00:00:00Z") }));

const { DisplayController } = await import("./DisplayController.ts");

const app = new Hono();
app.get("/display/:panelId?", DisplayController.getDisplayData);

const panel = (over: Record<string, unknown> = {}) => ({
  id: 1,
  serviceId: null,
  mediaType: "youtube",
  mediaUrl: "",
  videoPlaylist: null,
  playMediaAudio: false,
  panelServices: [],
  panelRooms: [],
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  prisma.displayPanelRoom.findMany.mockResolvedValue([]);
  prisma.ticket.findFirst.mockResolvedValue(null);
  prisma.ticket.findMany.mockResolvedValue([]);
  prisma.serviceRoom.findMany.mockResolvedValue([]);
  prisma.workflowStep.findMany.mockResolvedValue([]);
  prisma.priorityType.findMany.mockResolvedValue([]);
});

describe("DisplayController.getDisplayData", () => {
  it("retorna 404 sem panelId, com id inválido ou painel inexistente (nunca 'todas as chamadas')", async () => {
    prisma.displaySettings.findUnique.mockResolvedValue(null);
    expect((await app.request("/display")).status).toBe(404);
    expect((await app.request("/display/abc")).status).toBe(404);
    expect((await app.request("/display/99")).status).toBe(404);
    expect(prisma.ticket.findMany).not.toHaveBeenCalled();
  });

  it("painel só com unidade (sem serviços nem salas) chama todos os serviços ativos da unidade", async () => {
    prisma.displaySettings.findUnique.mockResolvedValue(panel({ unitId: 4 }));
    prisma.service.findMany.mockResolvedValue([{ id: 21 }, { id: 22 }]);
    prisma.ticket.findFirst.mockResolvedValue(null);
    prisma.ticket.findMany.mockResolvedValue([]);
    const res = await app.request("/display/1");
    expect(res.status).toBe(200);
    expect(prisma.ticket.findFirst.mock.calls[0][0].where).toMatchObject({ unitId: 4 });
    expect(prisma.service.findMany).toHaveBeenCalledWith({ where: { unitId: 4, isActive: true }, select: { id: true } });
    const waiting = prisma.ticket.findMany.mock.calls.map((c: any[]) => c[0]).find((q: any) => q.where.status === "waiting");
    expect(waiting.where.serviceId).toEqual({ in: [21, 22] });
  });

  it("painel sem serviço, sala nem unidade segue vazio", async () => {
    prisma.displaySettings.findUnique.mockResolvedValue(panel({ unitId: null }));
    expect((await (await app.request("/display/1")).json()).currentCall).toBeNull();
    expect(prisma.ticket.findFirst).not.toHaveBeenCalled();
  });

  it("painel desativado responde 404 como se não existisse e não consulta tickets", async () => {
    prisma.displaySettings.findUnique.mockResolvedValue(panel({ isActive: false, panelRooms: [{ roomId: 7 }] }));
    expect((await app.request("/display/5")).status).toBe(404);
    expect(prisma.ticket.findMany).not.toHaveBeenCalled();
  });

  it("painel sem serviço nem sala devolve vazio e não consulta tickets", async () => {
    prisma.displaySettings.findUnique.mockResolvedValue(panel());
    const res = await app.request("/display/1");
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.currentCall).toBeNull();
    expect(body.lastCalls).toEqual([]);
    expect(body.nextCalls).toEqual([]);
    expect(body.media.type).toBe("youtube");
    expect(prisma.ticket.findFirst).not.toHaveBeenCalled();
    expect(prisma.ticket.findMany).not.toHaveBeenCalled();
  });

  it("aplica filtro de serviço e sala em currentCall e lastCalls", async () => {
    prisma.displaySettings.findUnique.mockResolvedValue(
      panel({ panelServices: [{ serviceId: 5 }], panelRooms: [{ roomId: 7 }] }),
    );
    await app.request("/display/1");
    expect(prisma.ticket.findFirst.mock.calls[0][0].where).toMatchObject({
      serviceId: { in: [5] },
      roomId: { in: [7] },
    });
    const lastWhere = prisma.ticket.findMany.mock.calls[0][0].where;
    expect(lastWhere.serviceId).toEqual({ in: [5] });
    expect(lastWhere.status).toEqual({ not: "waiting" });
    expect(lastWhere.OR[0]).toEqual({ roomId: { in: [7] } });
    // "chamada por uma sala do painel" vem da linha do tempo (inclui o chamar próxima), não de coluna CSV
    expect(lastWhere.OR[1]).toEqual({ events: { some: { eventType: { in: ["called", "recalled"] }, roomId: { in: [7] } } } });
    expect(lastWhere.OR).toHaveLength(2);
  });

  it("painel só de salas: fila de espera limitada aos serviços dessas salas", async () => {
    prisma.displaySettings.findUnique.mockResolvedValue(panel({ panelRooms: [{ roomId: 7 }] }));
    prisma.serviceRoom.findMany.mockResolvedValue([{ serviceId: 3 }]);
    await app.request("/display/1");
    const waitingCall = prisma.ticket.findMany.mock.calls.find((c) => c[0].where.status === "waiting");
    expect(waitingCall?.[0].where.serviceId).toEqual({ in: [3] });
  });

  it("painel só de salas sem serviços nas salas não lista fila de espera", async () => {
    prisma.displaySettings.findUnique.mockResolvedValue(panel({ panelRooms: [{ roomId: 7 }] }));
    const body = await (await app.request("/display/1")).json();
    expect(body.nextCalls).toEqual([]);
    expect(prisma.ticket.findMany.mock.calls.some((c) => c[0].where.status === "waiting")).toBe(false);
  });

  it("fila de espera em workflow só inclui tickets na etapa das salas do painel", async () => {
    prisma.displaySettings.findUnique.mockResolvedValue(
      panel({ panelServices: [{ serviceId: 5 }], panelRooms: [{ roomId: 7 }] }),
    );
    prisma.workflowStep.findMany.mockResolvedValue([{ workflowId: 10, stepOrder: 2 }]);
    const mk = (id: number, currentStep: number) => ({
      id, ticketNumber: `A${id}`, workflowId: 10, currentStep, service: { name: "S" },
      createdAt: new Date(), isPriority: false,
    });
    prisma.ticket.findMany.mockImplementation(async (args: any) =>
      args.where.status === "waiting" ? [mk(1, 1), mk(2, 2)] : [],
    );
    const body = await (await app.request("/display/1")).json();
    expect(body.nextCalls.map((t: any) => t.id)).toEqual([2]);
  });

  it("currentCall/lastCalls/nextCalls trazem tipo, nome e emoji da prioridade e nenhum dado além do já público", async () => {
    prisma.displaySettings.findUnique.mockResolvedValue(panel({ panelServices: [{ serviceId: 5 }] }));
    prisma.priorityType.findMany.mockResolvedValue([{ code: "pcd", name: "PCD", emoji: "♿" }]);
    const mk = (id: number, isPriority: boolean, priorityType: string | null) => ({
      id, ticketNumber: `A${id}`, workflowId: null, service: { name: "S" }, createdAt: new Date(), isPriority, priorityType,
    });
    prisma.ticket.findFirst.mockResolvedValue(mk(1, true, "pcd"));
    prisma.ticket.findMany.mockImplementation(async (args: any) =>
      args.where.status === "waiting" ? [mk(3, true, "scheduled")] : [mk(2, false, null)],
    );
    const body = await (await app.request("/display/1")).json();
    expect(body.currentCall).toMatchObject({ is_priority: 1, priority_type: "pcd", priority_name: "PCD", priority_emoji: "♿" });
    expect(body.lastCalls[0]).toMatchObject({ is_priority: 0, priority_type: null, priority_name: null, priority_emoji: null });
    expect(body.nextCalls[0]).toMatchObject({ priority_type: "scheduled", priority_name: "Agendado" });
  });

  it("falha ao ler o catálogo não derruba o painel (fallback ao código)", async () => {
    prisma.displaySettings.findUnique.mockResolvedValue(panel({ panelServices: [{ serviceId: 5 }] }));
    prisma.priorityType.findMany.mockRejectedValue(new Error("db"));
    prisma.ticket.findFirst.mockResolvedValue({
      id: 1, ticketNumber: "A1", service: {}, createdAt: new Date(), isPriority: true, priorityType: "pcd",
    });
    const res = await app.request("/display/1");
    expect(res.status).toBe(200);
    expect((await res.json()).currentCall).toMatchObject({ priority_name: "pcd", priority_emoji: null });
  });

  it("contrato público: a resposta do painel nunca carrega empresaOperadoraId nem dado interno do ticket", async () => {
    prisma.displaySettings.findUnique.mockResolvedValue(panel({ unitId: 4, empresaOperadoraId: 7 }));
    prisma.service.findMany.mockResolvedValue([{ id: 21 }]);
    const row = {
      id: 3, empresaOperadoraId: 7, ticketNumber: "A001", status: "called", calledAt: new Date(), createdAt: new Date(), isPriority: false,
      operatorId: 9, notes: "n", service: { name: "S", color: "#fff", empresaOperadoraId: 7, slaMinutes: 5 }, room: { name: "G1", roomType: "x", empresaOperadoraId: 7 },
    };
    prisma.ticket.findFirst.mockResolvedValue(row);
    prisma.ticket.findMany.mockResolvedValue([row]);
    const body = await (await app.request("/display/1")).json();
    const text = JSON.stringify(body);
    expect(text).not.toMatch(/empresaOperadoraId|empresa_operadora_id|operatorId|notes|slaMinutes/);
    expect(Object.keys(body.currentCall).sort()).toEqual(
      expect.arrayContaining(["id", "ticket_number", "service_name", "room_name", "called_at", "status"]),
    );
  });

  describe("exclusividade de sala entre painéis", () => {
    const foraDe = (where: any) => where.AND?.[0]?.OR;

    it("painel só de serviço não mostra chamadas das salas escolhidas em outro painel (atual e recentes)", async () => {
      prisma.displaySettings.findUnique.mockResolvedValue(panel({ empresaOperadoraId: 1, panelServices: [{ serviceId: 2 }] }));
      prisma.displayPanelRoom.findMany.mockResolvedValue([{ roomId: 7 }, { roomId: 7 }, { roomId: 8 }]);
      expect((await app.request("/display/3")).status).toBe(200);
      expect(prisma.displayPanelRoom.findMany).toHaveBeenCalledWith({
        where: { panelId: { not: 3 }, panel: { isActive: true, empresaOperadoraId: 1 } },
        select: { roomId: true },
      });
      const esperado = [{ roomId: null }, { roomId: { notIn: [7, 8] } }];
      expect(foraDe(prisma.ticket.findFirst.mock.calls[0][0].where)).toEqual(esperado);
      const recentes = prisma.ticket.findMany.mock.calls.map((c: any[]) => c[0]).find((q: any) => q.where.calledAt);
      expect(foraDe(recentes.where)).toEqual(esperado);
    });

    it("painel com salas não muda e nem consulta salas de outros painéis", async () => {
      prisma.displaySettings.findUnique.mockResolvedValue(panel({ panelRooms: [{ roomId: 7 }] }));
      await app.request("/display/3");
      expect(prisma.displayPanelRoom.findMany).not.toHaveBeenCalled();
      expect(prisma.ticket.findFirst.mock.calls[0][0].where.AND).toBeUndefined();
      expect(prisma.ticket.findFirst.mock.calls[0][0].where.roomId).toEqual({ in: [7] });
    });

    it("sem salas de outros painéis, o painel só de serviço segue igual (sem filtro novo)", async () => {
      prisma.displaySettings.findUnique.mockResolvedValue(panel({ panelServices: [{ serviceId: 2 }] }));
      await app.request("/display/3");
      expect(prisma.ticket.findFirst.mock.calls[0][0].where.AND).toBeUndefined();
    });

    it("fila de espera: etapa de workflow que só tem salas de outro painel não entra nas próximas senhas", async () => {
      prisma.displaySettings.findUnique.mockResolvedValue(panel({ panelServices: [{ serviceId: 2 }] }));
      prisma.displayPanelRoom.findMany.mockResolvedValue([{ roomId: 7 }]);
      prisma.workflowStep.findMany.mockResolvedValue([{ workflowId: 9, stepOrder: 1, workflowStepRooms: [{ roomId: 7 }] }]);
      prisma.ticket.findMany.mockImplementation(async (q: any) =>
        q.where.status === "waiting"
          ? [
              { id: 1, ticketNumber: "A1", workflowId: 9, currentStep: 1, service: {} },
              { id: 2, ticketNumber: "A2", workflowId: 9, currentStep: 2, service: {} },
              { id: 3, ticketNumber: "A3", workflowId: null, currentStep: null, service: {} },
            ]
          : [],
      );
      const body = await (await app.request("/display/3")).json();
      expect(body.nextCalls.map((t: any) => t.ticket_number)).toEqual(["A2", "A3"]);
    });
  });
});
