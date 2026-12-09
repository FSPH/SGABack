import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

// Fase 2 da refatoração do banco: exclusão barrada por FK RESTRICT vira 409 e vínculos sala/serviço sem duplicata.
const tx: any = {
  serviceRoom: { findMany: vi.fn(), deleteMany: vi.fn(), createMany: vi.fn() },
  serviceCancelReason: { findMany: vi.fn(), deleteMany: vi.fn(), update: vi.fn(), create: vi.fn() },
  displaySettings: { create: vi.fn(async () => ({ id: 42 })) },
  displayPanelService: { createMany: vi.fn() },
  displayPanelRoom: { createMany: vi.fn() },
};
// Checagem de empresa (assertTenantRefs/requireInTenant): todo id informado "existe" na empresa do contexto.
const countAll = { count: async ({ where }: any) => (Array.isArray(where.id?.in) ? where.id.in.length : 1) };
const prismaMock: any = {
  unit: { delete: vi.fn(), ...countAll },
  room: { ...countAll },
  totem: { ...countAll },
  service: { delete: vi.fn(), findUnique: vi.fn(), ...countAll },
  serviceCancelReason: { findMany: vi.fn() },
  workflow: { findUnique: vi.fn() },
  displaySettings: { findUnique: vi.fn(), update: vi.fn() },
  ticket: { findMany: vi.fn(), groupBy: vi.fn() },
  ticketEvent: { findMany: vi.fn() },
  serviceRoom: { deleteMany: vi.fn(), createMany: vi.fn() },
  $transaction: vi.fn(async (arg: any) => (typeof arg === "function" ? arg(tx) : Promise.all(arg))),
};
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));
const totemModel = { findById: vi.fn(), update: vi.fn() };
vi.mock("../../infra/Totem.ts", () => ({ TotemModel: totemModel }));
vi.mock("../../infra/realtime/websocket.ts", () => ({ broadcastUpdate: vi.fn(), isOperatorConnected: vi.fn() }));
vi.mock("../../../../platform/auth/authMiddleware.ts", async () => ({
  default: (await import("../../../../test/fakeAuth.ts")).fakeAuthMiddleware,
}));

const { default: admin, parsePriorityExtras, logoUrlError } = await import("./admin.ts");
const app = new Hono();
app.route("/api/admin", admin);
const call = (method: string, path: string, body?: unknown) =>
  app.request(`/api/admin${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const fkError = () => Object.assign(new Error("Foreign key constraint violated"), { code: "P2003" });

beforeEach(() => {
  vi.clearAllMocks();
  tx.serviceRoom.findMany.mockResolvedValue([]);
});

describe("exclusão de unidade/serviço com histórico (FK RESTRICT)", () => {
  it.each([
    ["/units/3", "unit", /unidade.*Desative-a/],
    ["/services/4", "service", /serviço.*Desative-o/],
  ])("DELETE %s com vínculos => 409 IN_USE e mensagem para desativar", async (path, model, msg) => {
    prismaMock[model].delete.mockRejectedValue(fkError());
    const res = await call("DELETE", path);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("IN_USE");
    expect(body.error).toMatch(msg);
  });

  it("sem vínculos: exclui (200)", async () => {
    prismaMock.unit.delete.mockResolvedValue({});
    prismaMock.service.delete.mockResolvedValue({});
    expect((await call("DELETE", "/units/3")).status).toBe(200);
    expect((await call("DELETE", "/services/4")).status).toBe(200);
    expect(prismaMock.unit.delete).toHaveBeenCalledWith({ where: { id: 3 } });
  });

  it("outro erro não é mascarado como conflito (500)", async () => {
    prismaMock.unit.delete.mockRejectedValue(new Error("conexão caiu"));
    expect((await call("DELETE", "/units/3")).status).toBe(500);
  });

  it("id não numérico => 400 sem tocar no banco", async () => {
    expect((await call("DELETE", "/units/abc")).status).toBe(400);
    expect(prismaMock.unit.delete).not.toHaveBeenCalled();
  });
});

describe("vínculos sala x serviço sem duplicata", () => {
  it("POST /rooms/:id/services: deduplica, ignora inválidos e faz o diff numa transação", async () => {
    tx.serviceRoom.findMany.mockResolvedValue([{ serviceId: 1 }, { serviceId: 9 }]);
    const res = await call("POST", "/rooms/5/services", { service_ids: [1, 2, 2, "3", "x", -1, 3] });
    expect(res.status).toBe(200);
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.serviceRoom.deleteMany).toHaveBeenCalledWith({ where: { roomId: 5, serviceId: { in: [9] } } });
    expect(tx.serviceRoom.createMany).toHaveBeenCalledWith({
      data: [
        { serviceId: 2, roomId: 5 },
        { serviceId: 3, roomId: 5 },
      ],
      skipDuplicates: true,
    });
  });

  it("POST /rooms/:id/services sem lista => 400", async () => {
    expect((await call("POST", "/rooms/5/services", { service_ids: "1,2" })).status).toBe(400);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it("POST /services/:id/rooms: deduplica as salas", async () => {
    const res = await call("POST", "/services/4/rooms", { room_ids: [7, 7, 8] });
    expect(res.status).toBe(200);
    expect(prismaMock.serviceRoom.createMany).toHaveBeenCalledWith({
      data: [
        { serviceId: 4, roomId: 7 },
        { serviceId: 4, roomId: 8 },
      ],
    });
    expect((await call("POST", "/services/4/rooms", { room_ids: null })).status).toBe(400);
  });
});

describe("PUT /services/:id/cancel-reasons (motivos de finalização por serviço)", () => {
  const put = (reasons: unknown) => call("PUT", "/services/4/cancel-reasons", { reasons });
  beforeEach(() => {
    prismaMock.service.findUnique.mockResolvedValue({ id: 4 });
    tx.serviceCancelReason.findMany.mockReset();
    tx.serviceCancelReason.findMany.mockResolvedValueOnce([{ id: 1 }, { id: 2 }]).mockResolvedValue([{ id: 1, label: "Desistiu", sortOrder: 0 }]);
  });

  it("recusa texto vazio, comprido, repetido (sem caixa) e lista grande", async () => {
    for (const reasons of [[{ label: " " }], [{ label: "x".repeat(101) }], [{ label: "Desistiu" }, { label: "desistiu" }], Array.from({ length: 31 }, (_, i) => ({ label: `m${i}` }))]) {
      const res = await put(reasons);
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe("VALIDATION_ERROR");
    }
    expect(tx.serviceCancelReason.deleteMany).not.toHaveBeenCalled();
  });

  it("mantém o id dos existentes, cria os novos, apaga os que saíram e grava a ordem", async () => {
    const res = await put([{ id: 1, label: " Desistiu " }, { id: 99, label: "De outro serviço" }, { label: "Novo" }]);
    expect(res.status).toBe(200);
    expect(tx.serviceCancelReason.deleteMany).toHaveBeenCalledWith({ where: { serviceId: 4, id: { notIn: [1] } } });
    expect(tx.serviceCancelReason.update).toHaveBeenCalledWith({ where: { id: 1 }, data: { label: "Desistiu", sortOrder: 0, isActive: true } });
    expect(tx.serviceCancelReason.create).toHaveBeenCalledTimes(2); // id 99 não é do serviço: vira novo, nunca altera o de outro serviço
    expect(tx.serviceCancelReason.create).toHaveBeenCalledWith({ data: { serviceId: 4, label: "Novo", sortOrder: 2 } });
  });

  it("serviço inexistente => 404", async () => {
    prismaMock.service.findUnique.mockResolvedValue(null);
    expect((await put([])).status).toBe(404);
  });
});

describe("GET /workflows/:id/diagram", () => {
  const wf = { id: 3, name: "Doação completa", service: { name: "Doação de sangue" }, steps: [
    { stepOrder: 1, name: "Recepção", workflowStepRooms: [{ room: { name: "R2" } }, { room: { name: "R1" } }] },
    { stepOrder: 2, name: null, workflowStepRooms: [] },
  ] };

  it("período inválido => 400; fluxo inexistente => 404", async () => {
    expect((await call("GET", "/workflows/3/diagram?period=ano")).status).toBe(400);
    prismaMock.workflow.findUnique.mockResolvedValue(null);
    expect((await call("GET", "/workflows/3/diagram")).status).toBe(404);
  });

  it("devolve o diagrama com as etapas, salas em ordem e a fila ao vivo; sem cache", async () => {
    prismaMock.workflow.findUnique.mockResolvedValue(wf);
    prismaMock.ticket.findMany.mockResolvedValue([{ id: 1 }]);
    prismaMock.ticketEvent.findMany.mockResolvedValue([{ id: 1n, ticketId: 1, eventType: "created", occurredAt: new Date(), operatorId: null, step: 1, roomId: null, reason: null }]);
    prismaMock.ticket.groupBy.mockResolvedValue([{ currentStep: 1, status: "waiting", _count: { _all: 2 } }, { currentStep: 1, status: "in_service", _count: { _all: 1 } }]);
    const res = await call("GET", "/workflows/3/diagram?period=semana");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body).toMatchObject({ workflowId: 3, name: "Doação completa", serviceName: "Doação de sangue", period: "week", entries: 1, inProgress: 1, truncated: false });
    expect(body.steps[0]).toMatchObject({ order: 1, name: "Recepção", rooms: ["R1", "R2"], queue: 2, serving: 1 });
    expect(body.steps[1].name).toBe("Etapa 2");
    expect(JSON.stringify(body)).not.toMatch(/customer|cpf/i);
  });
});

describe("parsePriorityExtras (nível e ícone do tipo de prioridade)", () => {
  it("ausente = não muda; nível de 1 a 99; ícone Lucide ou vazio", () => {
    expect(parsePriorityExtras({})).toEqual({ ok: true });
    expect(parsePriorityExtras({ priority_level: "3", icon: "hand-heart" })).toEqual({ ok: true, level: 3, icon: "hand-heart" });
    expect(parsePriorityExtras({ icon: "" })).toEqual({ ok: true, icon: null });
    expect(parsePriorityExtras({ icon: null })).toEqual({ ok: true, icon: null });
  });
  it.each([[{ priority_level: 0 }], [{ priority_level: 100 }], [{ priority_level: 1.5 }], [{ priority_level: "x" }], [{ icon: "Heart" }], [{ icon: "<img onerror=x>" }], [{ icon: "a--b" }], [{ icon: "a".repeat(61) }], [{ icon: 5 }]])("recusa %j", (body) => {
    expect(parsePriorityExtras(body as Record<string, unknown>).ok).toBe(false);
  });
});

describe("POST /totems/:id/toggle", () => {
  it("alterna a situação e devolve o novo valor; totem inexistente => 404", async () => {
    totemModel.findById.mockResolvedValue({ id: 3, isActive: true });
    const res = await call("POST", "/totems/3/toggle");
    expect(await res.json()).toEqual({ success: true, is_active: 0 });
    expect(totemModel.update).toHaveBeenCalledWith(3, { isActive: false });
    totemModel.findById.mockResolvedValue({ id: 3, isActive: false });
    expect((await (await call("POST", "/totems/3/toggle")).json()).is_active).toBe(1);
    totemModel.findById.mockResolvedValue(null);
    expect((await call("POST", "/totems/3/toggle")).status).toBe(404);
  });
});

describe("POST /display-panels/:id/toggle", () => {
  it("alterna a situação do painel; inexistente => 404", async () => {
    prismaMock.displaySettings.findUnique.mockResolvedValue({ isActive: true });
    expect(await (await call("POST", "/display-panels/8/toggle")).json()).toEqual({ success: true, is_active: 0 });
    expect(prismaMock.displaySettings.update).toHaveBeenCalledWith({ where: { id: 8 }, data: { isActive: false } });
    prismaMock.displaySettings.findUnique.mockResolvedValue({ isActive: false });
    expect((await (await call("POST", "/display-panels/8/toggle")).json()).is_active).toBe(1);
    prismaMock.displaySettings.findUnique.mockResolvedValue(null);
    expect((await call("POST", "/display-panels/8/toggle")).status).toBe(404);
  });
});

describe("POST /display-panels com unidade", () => {
  const base = { name: "Recepção", media_type: "youtube" };
  it("sem serviço, sala nem unidade => 400; só a unidade basta (todos os serviços dela)", async () => {
    expect((await call("POST", "/display-panels", base)).status).toBe(400);
    const res = await call("POST", "/display-panels", { ...base, unit_id: 3 });
    expect(res.status).toBe(200);
    expect(tx.displaySettings.create.mock.calls.at(-1)[0].data).toMatchObject({ unitId: 3 });
    expect(tx.displayPanelService.createMany).toHaveBeenCalledWith({ data: [] });
  });
  it("com salas escolhidas grava a unidade junto", async () => {
    await call("POST", "/display-panels", { ...base, unit_id: 3, room_ids: [5, 6] });
    expect(tx.displayPanelRoom.createMany).toHaveBeenLastCalledWith({ data: [{ panelId: 42, roomId: 5 }, { panelId: 42, roomId: 6 }] });
  });
});

describe("logoUrlError (logo da unidade)", () => {
  it("aceita vazio, http(s) e imagem embutida PNG/JPEG", () => {
    for (const v of [undefined, null, "", "https://exemplo.com/logo.png", "http://exemplo.com/l.jpg", "data:image/png;base64,iVBORw0KGgo=", "data:image/jpeg;base64,/9j/4AAQ"]) expect(logoUrlError(v)).toBeNull();
  });
  it.each([["javascript:alert(1)"], ["data:image/svg+xml;base64,PHN2Zz4="], ["data:text/html;base64,PGI+"], ["ftp://x/y.png"], ["logo.png"], [42], ["https://x.com/" + "a".repeat(2100)], ["data:image/png;base64," + "A".repeat(200_001)]])("recusa %s", (v) => {
    expect(logoUrlError(v as never)).not.toBeNull();
  });
});
