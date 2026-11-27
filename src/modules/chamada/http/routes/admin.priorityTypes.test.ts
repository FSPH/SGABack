import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

// Tipo de prioridade do sistema "Agendado" (code 'scheduled'): protegido contra excluir/desativar/trocar o code.
const prismaMock: any = {
  priorityType: { findUnique: vi.fn(), update: vi.fn(), delete: vi.fn(), create: vi.fn(), findMany: vi.fn() },
};
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));
vi.mock("../../infra/realtime/websocket.ts", () => ({ broadcastUpdate: vi.fn(), isOperatorConnected: vi.fn() }));
vi.mock("../../../../platform/auth/authMiddleware.ts", () => ({ default: async (_c: any, next: any) => next() }));
vi.mock("../../../../platform/auth/requireAdmin.ts", () => ({ requireAdminUnlessPublicRead: () => async (_c: any, next: any) => next() }));

const admin = (await import("./admin.ts")).default;
const app = new Hono();
app.route("/api/admin", admin);
const call = (method: string, path: string, body?: unknown) =>
  app.request(`/api/admin${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const scheduled = { code: "scheduled", isActive: true };
const elderly = { code: "elderly", isActive: true };

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.priorityType.findUnique.mockResolvedValue(scheduled);
  prismaMock.priorityType.update.mockResolvedValue({});
  prismaMock.priorityType.delete.mockResolvedValue({});
});

describe("tipo de prioridade 'scheduled' é do sistema", () => {
  it("DELETE => 409 PRIORITY_TYPE_PROTECTED e nada é apagado", async () => {
    const res = await call("DELETE", "/priority-types/9");
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("PRIORITY_TYPE_PROTECTED");
    expect(prismaMock.priorityType.delete).not.toHaveBeenCalled();
  });

  it("toggle ativo => 409 (não desativa); inativo (legado) pode ser reativado", async () => {
    const res = await call("POST", "/priority-types/9/toggle");
    expect(res.status).toBe(409);
    expect(prismaMock.priorityType.update).not.toHaveBeenCalled();

    prismaMock.priorityType.findUnique.mockResolvedValue({ code: "scheduled", isActive: false });
    expect((await call("POST", "/priority-types/9/toggle")).status).toBe(200);
    expect(prismaMock.priorityType.update).toHaveBeenCalledWith({ where: { id: 9 }, data: { isActive: true } });
  });

  it("PUT trocando o code => 409; mantendo o code (edita nome/emoji) => 200", async () => {
    const body = { name: "Agendado", description: "d", emoji: "📅", code: "outro", display_order: 100 };
    expect((await call("PUT", "/priority-types/9", body)).status).toBe(409);
    expect(prismaMock.priorityType.update).not.toHaveBeenCalled();
    expect((await call("PUT", "/priority-types/9", { ...body, code: "scheduled" })).status).toBe(200);
    expect(prismaMock.priorityType.update).toHaveBeenCalledTimes(1);
  });

  it("PUT de OUTRO tipo com code 'scheduled' => 409 PRIORITY_CODE_RESERVED", async () => {
    prismaMock.priorityType.findUnique.mockResolvedValue(elderly);
    const res = await call("PUT", "/priority-types/1", { name: "Idosos", description: "d", emoji: "x", code: "scheduled" });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("PRIORITY_CODE_RESERVED");
    expect(prismaMock.priorityType.update).not.toHaveBeenCalled();
  });

  it("POST: corpo sem name/code => 400; code 'scheduled' existente => 409; válido => 200", async () => {
    expect((await call("POST", "/priority-types", { name: "x" })).status).toBe(400);
    expect((await call("POST", "/priority-types", { name: 5, code: "a" })).status).toBe(400);
    const res = await call("POST", "/priority-types", { name: "Outro", code: "scheduled", description: "d", emoji: "x" });
    expect(res.status).toBe(409);
    expect(prismaMock.priorityType.create).not.toHaveBeenCalled();
    prismaMock.priorityType.create.mockResolvedValue({ id: 3 });
    expect((await call("POST", "/priority-types", { name: "Novo", code: "novo", description: "d", emoji: "x" })).status).toBe(200);
    expect(prismaMock.priorityType.create).toHaveBeenCalledTimes(1);
  });

  it("outros tipos continuam editáveis, desativáveis e excluíveis", async () => {
    prismaMock.priorityType.findUnique.mockResolvedValue(elderly);
    expect((await call("DELETE", "/priority-types/1")).status).toBe(200);
    expect((await call("POST", "/priority-types/1/toggle")).status).toBe(200);
    expect((await call("PUT", "/priority-types/1", { name: "Idosos", description: "d", emoji: "👴", code: "elderly2" })).status).toBe(200);
  });
});
