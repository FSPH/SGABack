import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";
import type { AuthContext } from "../../../../platform/auth/authPort.ts";
import type { EstoqueParamDto } from "../../domain/estoqueParams.ts";
import { createPrismaMock } from "../../../../test/prismaMock.ts";

const queryParamsPg = vi.fn();
const getParamByIdPg = vi.fn();
const updateParamPg = vi.fn();
const invalidateEstoqueCache = vi.fn();
let prismaMock: any = createPrismaMock();
vi.mock("../../infra/hemovida/HemovidaEstoqueParamRepository.ts", () => ({ queryParamsPg, getParamByIdPg, updateParamPg }));
vi.mock("../../infra/hemovida/estoqueQuery.ts", () => ({ queryEstoque: vi.fn(), invalidateEstoqueCache }));
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));

const { HemovidaController } = await import("./hemovidaController.ts");

const EMPRESA_ID = 7;
const USER_ID = 42;

/** Injeta auth (empresa) e o usuário do barramento (id do operador para a auditoria) no contexto. */
function withAuth(empresaId: number) {
  return async (c: Parameters<typeof HemovidaController.patchParam>[0], next: () => Promise<void>) => {
    c.set("auth", { empresaId } as unknown as AuthContext);
    c.set("user", { id: USER_ID });
    await next();
  };
}

function makeApp(empresaId = EMPRESA_ID) {
  const a = new Hono();
  a.use("/params/*", withAuth(empresaId));
  a.use("/params", withAuth(empresaId));
  a.get("/params", HemovidaController.getParams);
  a.patch("/params/:id", HemovidaController.patchParam);
  return a;
}

const atual: EstoqueParamDto = {
  id_param: 1, grupoabo: "A", fatorrh: "+", estoque_min: 10,
  estoque_emergencia: 0.5, estoque_critico_min: 1, estoque_critico_max: 2,
  estoque_alerta_min: 2, estoque_alerta_max: 3, estoque_ideal: 4,
};

const patch = (id: string, body: unknown, empresaId = EMPRESA_ID) => {
  const app = makeApp(empresaId);
  return app.request(`/params/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
};

beforeEach(() => {
  prismaMock = createPrismaMock();
  queryParamsPg.mockReset();
  getParamByIdPg.mockReset().mockResolvedValue(atual);
  updateParamPg.mockReset().mockResolvedValue(true);
  invalidateEstoqueCache.mockReset();
});

describe("HemovidaController params", () => {
  it("GET devolve os parâmetros DA EMPRESA do token", async () => {
    queryParamsPg.mockResolvedValue([atual]);
    const res = await makeApp().request("/params");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([atual]);
    expect(queryParamsPg).toHaveBeenCalledWith(EMPRESA_ID);
  });

  it("PATCH parcial mescla com o atual, grava todos os campos na empresa, audita, invalida o cache da empresa e devolve a linha RELIDA", async () => {
    const relido = { ...atual, estoque_ideal: 5, estoque_min: 12 };
    getParamByIdPg.mockResolvedValueOnce(atual).mockResolvedValueOnce(relido);
    const res = await patch("1", { estoque_ideal: 5, estoque_min: 12 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(relido);
    expect(getParamByIdPg).toHaveBeenNthCalledWith(1, EMPRESA_ID, 1);
    expect(getParamByIdPg).toHaveBeenNthCalledWith(2, EMPRESA_ID, 1);
    expect(updateParamPg).toHaveBeenCalledWith(EMPRESA_ID, 1, {
      estoque_min: 12, estoque_emergencia: 0.5, estoque_critico_min: 1, estoque_critico_max: 2,
      estoque_alerta_min: 2, estoque_alerta_max: 3, estoque_ideal: 5,
    }, expect.anything());
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    const [entry] = prismaMock.captacaoAuditLog.createMany.mock.calls[0][0].data;
    expect(entry).toMatchObject({ action: "UPDATE_STOCK_PARAMS", userId: USER_ID, details: { paramId: 1, tipo: "A+", fields: ["estoque_min", "estoque_ideal"] } });
    expect(invalidateEstoqueCache).toHaveBeenCalledExactlyOnceWith(EMPRESA_ID);
  });

  it("PATCH com ordem inválida => 400 INVALID_ORDER sem gravar", async () => {
    const res = await patch("1", { estoque_emergencia: 1.5 });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("INVALID_ORDER");
    expect(body.error).toMatch(/estoque_emergencia/);
    expect(updateParamPg).not.toHaveBeenCalled();
  });

  it("PATCH de id inexistente (ou de outra empresa) => 404", async () => {
    getParamByIdPg.mockResolvedValue(null);
    expect((await patch("99", { estoque_ideal: 5 })).status).toBe(404);
    expect(updateParamPg).not.toHaveBeenCalled();
  });

  it("PATCH com id não numérico => 404", async () => {
    expect((await patch("abc", { estoque_ideal: 5 })).status).toBe(404);
    expect(getParamByIdPg).not.toHaveBeenCalled();
  });

  it("UPDATE sem linha afetada => 404, sem auditoria nem invalidação", async () => {
    updateParamPg.mockResolvedValue(false);
    expect((await patch("1", { estoque_ideal: 5 })).status).toBe(404);
    expect(prismaMock.captacaoAuditLog.createMany).not.toHaveBeenCalled();
    expect(invalidateEstoqueCache).not.toHaveBeenCalled();
  });

  it("aceita decimais com até 2 casas", async () => {
    expect((await patch("1", { estoque_alerta_max: 3.55, estoque_ideal: 4.07 })).status).toBe(200);
  });

  it.each([
    ["corpo vazio", {}],
    ["campo imutável", { grupoabo: "B" }],
    ["campo desconhecido", { foo: 1 }],
    ["string em vez de número", { estoque_ideal: "5" }],
    ["negativo", { estoque_ideal: -1 }],
    ["estoque_min fracionário", { estoque_min: 1.5 }],
    ["mais de 2 casas decimais", { estoque_ideal: 4.123 }],
    ["acima de decimal(10,2)", { estoque_ideal: 100000000 }],
  ])("PATCH inválido (%s) => 400 VALIDATION_ERROR", async (_label, body) => {
    const res = await patch("1", body);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("VALIDATION_ERROR");
    expect(updateParamPg).not.toHaveBeenCalled();
  });

  it("PATCH com JSON malformado => 400 INVALID_JSON", async () => {
    const res = await patch("1", "{");
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("INVALID_JSON");
  });
});
