/**
 * PUT/DELETE /hemovida/doadores/:id/telefone: validação do número (DonorPhoneSchema, só dígitos) e auditoria local
 * (UPDATE_DONOR_PHONE / REMOVE_DONOR_PHONE) na mesma transação, sem o número no registro de auditoria.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";
import type { AuthContext } from "../../../../platform/auth/authPort.ts";
import { createPrismaMock } from "../../../../test/prismaMock.ts";

let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));

const { HemovidaController } = await import("./hemovidaController.ts");

const EMPRESA_ID = 7;
const USER_ID = 42;

function makeApp() {
  const a = new Hono();
  a.use("*", async (c: Parameters<typeof HemovidaController.updatePhone>[0], next: () => Promise<void>) => {
    c.set("auth", { empresaId: EMPRESA_ID } as unknown as AuthContext);
    c.set("user", { id: USER_ID });
    await next();
  });
  a.put("/doadores/:id/telefone", HemovidaController.updatePhone);
  a.delete("/doadores/:id/telefone", HemovidaController.deletePhone);
  return a;
}

const put = (body: unknown) =>
  makeApp().request("/doadores/R123/telefone", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const del = () => makeApp().request("/doadores/R123/telefone", { method: "DELETE" });

const auditRows = () => prismaMock.captacaoAuditLog.createMany.mock.calls.flatMap((c: any) => c[0].data);

beforeEach(() => {
  prismaMock = createPrismaMock();
  prismaMock.hemovidaAjusteTelefone = { upsert: vi.fn(async () => ({})), deleteMany: vi.fn(async () => ({ count: 1 })) };
});

describe("HemovidaController telefone do doador", () => {
  it("PUT grava só os dígitos na empresa do token e audita UPDATE_DONOR_PHONE sem o número, na mesma transação", async () => {
    const res = await put({ numero: "(79) 99988-7766" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(prismaMock.hemovidaAjusteTelefone.upsert).toHaveBeenCalledWith({
      where: { registro_empresaOperadoraId: { registro: "R123", empresaOperadoraId: EMPRESA_ID } },
      create: { registro: "R123", empresaOperadoraId: EMPRESA_ID, numero: "79999887766" },
      update: { numero: "79999887766" },
    });
    expect(auditRows()).toEqual([
      expect.objectContaining({ action: "UPDATE_DONOR_PHONE", userId: USER_ID, details: { registro: "R123" } }),
    ]);
    const auditJson = JSON.stringify(prismaMock.captacaoAuditLog.createMany.mock.calls);
    expect(auditJson).not.toContain("99988");
    expect(auditJson).not.toContain("79999887766");
  });

  it("PUT aceita +55 (13 dígitos)", async () => {
    expect((await put({ numero: "+55 79 99988-7766" })).status).toBe(200);
    expect(prismaMock.hemovidaAjusteTelefone.upsert.mock.calls[0][0].update).toEqual({ numero: "5579999887766" });
  });

  it.each([
    ["ausente", {}],
    ["vazio", { numero: "" }],
    ["curto", { numero: "99988776" }],
    ["longo demais em dígitos", { numero: "55799998877661" }],
    ["texto sem dígitos", { numero: "abc" }],
    ["string acima do limite", { numero: "1".repeat(31) }],
    ["não string", { numero: 79999887766 }],
    ["campo extra", { numero: "79999887766", outro: 1 }],
  ])("PUT com número inválido (%s) => 400 sem gravar nem auditar", async (_caso, body) => {
    const res = await put(body);
    expect(res.status).toBe(400);
    expect(prismaMock.hemovidaAjusteTelefone.upsert).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAuditLog.createMany).not.toHaveBeenCalled();
  });

  it("PUT com JSON malformado => 400", async () => {
    expect((await put("{")).status).toBe(400);
    expect(prismaMock.hemovidaAjusteTelefone.upsert).not.toHaveBeenCalled();
  });

  it("PUT: falha ao gravar a auditoria propaga (fail-closed) e não responde ok", async () => {
    prismaMock.captacaoAuditLog.createMany.mockRejectedValueOnce(new Error("audit down"));
    const res = await put({ numero: "79999887766" });
    expect(res.status).toBe(500);
  });

  it("DELETE remove o ajuste da empresa e audita REMOVE_DONOR_PHONE (só o registro)", async () => {
    const res = await del();
    expect(res.status).toBe(200);
    expect(prismaMock.hemovidaAjusteTelefone.deleteMany).toHaveBeenCalledWith({ where: { registro: "R123", empresaOperadoraId: EMPRESA_ID } });
    expect(auditRows()).toEqual([
      expect.objectContaining({ action: "REMOVE_DONOR_PHONE", userId: USER_ID, details: { registro: "R123" } }),
    ]);
  });

  it("DELETE sem ajuste existente responde ok e não audita", async () => {
    prismaMock.hemovidaAjusteTelefone.deleteMany.mockResolvedValueOnce({ count: 0 });
    const res = await del();
    expect(res.status).toBe(200);
    expect(prismaMock.captacaoAuditLog.createMany).not.toHaveBeenCalled();
  });
});
