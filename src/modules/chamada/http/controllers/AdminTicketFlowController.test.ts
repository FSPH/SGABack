import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";

const svc = { listActive: vi.fn(), move: vi.fn() };
const broadcast = vi.fn();
let user: any = { id: 99, fullname: "Admin Fulano" };

vi.mock("../../application/TicketStepAdminService.ts", async (orig) => ({
  ...(await orig<typeof import("../../application/TicketStepAdminService.ts")>()),
  TicketStepAdminService: svc,
}));
vi.mock("../../infra/realtime/websocket.ts", () => ({ broadcastUpdate: broadcast }));

const { AdminTicketFlowController } = await import("./AdminTicketFlowController.ts");

const app = new Hono();
app.use(async (c, next) => { c.set("user" as never, user as never); await next(); });
app.get("/active", AdminTicketFlowController.listActive);
app.post("/:id/move", AdminTicketFlowController.move);

const post = (id: string, body: unknown) =>
  app.request(`/${id}/move`, {
    method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body),
  });
const valid = { direction: "forward", from_step: 1, reason: "  cliente pediu  " };
const okResult = {
  ok: true,
  response: { success: true, ticket_id: 5, from_step: 1, to_step: 2, to_step_name: "Coleta", from_status: "waiting", to_status: "waiting" },
};

beforeEach(() => {
  vi.clearAllMocks();
  user = { id: 99, fullname: "Admin Fulano" };
  broadcast.mockResolvedValue(undefined);
  svc.move.mockResolvedValue(okResult);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("GET /active", () => {
  it("unitId ausente/inválido => 400 INVALID_ID", async () => {
    for (const q of ["", "?unitId=abc", "?unitId=0", "?unitId=-1"]) {
      const res = await app.request(`/active${q}`);
      expect(res.status, q).toBe(400);
      expect((await res.json()).code).toBe("INVALID_ID");
    }
    expect(svc.listActive).not.toHaveBeenCalled();
  });
  it("200 { tickets }", async () => {
    svc.listActive.mockResolvedValue([{ id: 1 }]);
    const res = await app.request("/active?unitId=3");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tickets: [{ id: 1 }] });
    expect(svc.listActive).toHaveBeenCalledWith(3);
  });
});

describe("POST /:id/move", () => {
  it("400 INVALID_ID", async () => {
    const res = await post("abc", valid);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("INVALID_ID");
  });
  it("401 sem operador autenticado", async () => {
    user = undefined;
    expect((await post("5", valid)).status).toBe(401);
    expect(svc.move).not.toHaveBeenCalled();
  });
  it.each([
    [{ ...valid, direction: "up" }, "INVALID_DIRECTION"],
    [{ from_step: 1, reason: "motivo ok" }, "INVALID_DIRECTION"],
    ["não é json", "INVALID_DIRECTION"],
    [{ ...valid, from_step: "1" }, "INVALID_STEP"],
    [{ ...valid, from_step: 1.5 }, "INVALID_STEP"],
    [{ ...valid, reason: "    ab  " }, "REASON_REQUIRED"],
    [{ ...valid, reason: 123 }, "REASON_REQUIRED"],
    [{ direction: "back", from_step: 1 }, "REASON_REQUIRED"],
    [{ ...valid, reason: "x".repeat(121) }, "REASON_TOO_LONG"],
  ])("400 %j => %s", async (body, code) => {
    const res = await post("5", body);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe(code);
    expect(svc.move).not.toHaveBeenCalled();
  });
  it.each([
    [{ ...valid, reason: "          " }, "REASON_REQUIRED"],
    [{ ...valid, reason: "\n\t  \n" }, "REASON_REQUIRED"],
    [{ ...valid, reason: null }, "REASON_REQUIRED"],
    [{ ...valid, from_step: null }, "INVALID_STEP"],
    [{ ...valid, from_step: undefined }, "INVALID_STEP"],
    [{ ...valid, from_step: [1] }, "INVALID_STEP"],
    [{ ...valid, from_step: Infinity }, "INVALID_STEP"],
    [{ ...valid, direction: "FORWARD" }, "INVALID_DIRECTION"],
    ["null", "INVALID_DIRECTION"],
    ["[]", "INVALID_DIRECTION"],
    ["", "INVALID_DIRECTION"],
  ])("400 (bordas) %j => %s", async (body, code) => {
    const res = await post("5", body);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe(code);
    expect(svc.move).not.toHaveBeenCalled();
  });
  it("remove caracteres de controle e bidi do motivo antes de validar/repassar", async () => {
    await post("5", { ...valid, reason: "mo\u0000ti‮vo\nok" });
    expect(svc.move.mock.calls[0][0].reason).toBe("motivook");
  });
  it("motivo só com caracteres de controle => REASON_REQUIRED", async () => {
    const res = await post("5", { ...valid, reason: "\u0000\u0001‮‏\u0007x" });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("REASON_REQUIRED");
  });
  it("ids inválidos (0, negativo, decimal) => 400 sem tocar o serviço", async () => {
    for (const id of ["0", "-1", "1.5"]) {
      expect((await post(id, valid)).status, id).toBe(400);
    }
    expect(svc.move).not.toHaveBeenCalled();
  });
  it("usuário com id 0 / sem id => 401", async () => {
    user = { id: 0, fullname: "X" };
    expect((await post("5", valid)).status).toBe(401);
    expect(svc.move).not.toHaveBeenCalled();
  });
  it("usuário sem nome => adminName undefined (não inventa)", async () => {
    user = { id: 99 };
    expect((await post("5", valid)).status).toBe(200);
    expect(svc.move.mock.calls[0][0].adminName).toBeUndefined();
  });
  it("from_step 0 ou negativo (inteiro) é repassado ao serviço, que decide STALE_STEP", async () => {
    await post("5", { ...valid, from_step: 0 });
    expect(svc.move.mock.calls[0][0].fromStep).toBe(0);
  });
  it("erro inesperado do serviço não é engolido como sucesso e não faz broadcast", async () => {
    svc.move.mockRejectedValue(new Error("db down"));
    const res = await post("5", valid);
    expect(res.status).toBe(500);
    expect(broadcast).not.toHaveBeenCalled();
  });
  it("motivo com 120 chars (após trim) é aceito", async () => {
    expect((await post("5", { ...valid, reason: ` ${"x".repeat(120)} ` })).status).toBe(200);
  });
  it.each([
    ["TICKET_NOT_FOUND", 404], ["INVALID_TICKET_STATUS", 409], ["STALE_STEP", 409], ["NO_WORKFLOW", 409],
    ["FIRST_WORKFLOW_STEP", 409], ["LAST_WORKFLOW_STEP", 409], ["TARGET_STEP_UNREACHABLE", 422],
  ])("serviço retorna %s => %i {error, code}, sem broadcast", async (code, status) => {
    svc.move.mockResolvedValue({ ok: false, code });
    const res = await post("5", valid);
    expect(res.status).toBe(status);
    const body = await res.json();
    expect(body.code).toBe(code);
    expect(typeof body.error).toBe("string");
    expect(broadcast).not.toHaveBeenCalled();
  });
  it("200: repassa comando normalizado e faz broadcast ticket_next_step", async () => {
    const res = await post("5", valid);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(okResult.response);
    expect(svc.move).toHaveBeenCalledWith({
      ticketId: 5, adminId: 99, adminName: "Admin Fulano", direction: "forward", fromStep: 1, reason: "cliente pediu",
    });
    expect(broadcast).toHaveBeenCalledWith(null, { type: "ticket_next_step", ticket_id: 5, operatorId: 99 });
  });
  it("falha no broadcast não gera 500", async () => {
    broadcast.mockRejectedValue(new Error("ws down"));
    expect((await post("5", valid)).status).toBe(200);
    expect(console.warn).toHaveBeenCalled();
  });
});
