import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import type { AuthContext } from "../../../../platform/auth/authPort.ts";
import type { EstoqueParamDto } from "../../domain/estoqueParams.ts";

const queryParams = vi.fn();
const getParamById = vi.fn();
const updateParam = vi.fn();
const invalidateEstoqueCache = vi.fn();
vi.mock("../../infra/mysql/estoqueParamsQuery.ts", () => ({ queryParams, getParamById, updateParam }));
vi.mock("../../infra/mysql/estoqueQuery.ts", () => ({ queryEstoque: vi.fn(), invalidateEstoqueCache }));

const { HemovidaController } = await import("./hemovidaController.ts");

const EMPRESA_ID = 7;

/** Injeta auth com empresaId no contexto. */
function withAuth(empresaId: number) {
  return async (c: Parameters<typeof HemovidaController.patchParam>[0], next: () => Promise<void>) => {
    c.set("auth", { empresaId } as unknown as AuthContext);
    await next();
  };
}

function makeApp(empresaId = EMPRESA_ID) {
  const a = new Hono();
  a.use("/params/*", withAuth(empresaId));
  a.get("/params", HemovidaController.getParams);
  a.patch("/params/:id", HemovidaController.patchParam);
  return a;
}

const atual: EstoqueParamDto = {
  id_param: 1, grupoabo: "A", fatorrh: "P", estoque_min: 10,
  estoque_emergencia: 0.5, estoque_critico_min: 1, estoque_critico_max: 2,
  estoque_alerta_min: 2, estoque_alerta_max: 3, estoque_ideal: 4,
};

const patch = (id: string, body: unknown, empresaId = EMPRESA_ID) => {
  const app = makeApp(empresaId);
  return app.request(`/params/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
};

beforeEach(() => {
  process.env.ESTOQUE_PARAMS_EMPRESA_ID = String(EMPRESA_ID);
  queryParams.mockReset();
  getParamById.mockReset().mockResolvedValue(atual);
  updateParam.mockReset().mockResolvedValue(true);
  invalidateEstoqueCache.mockReset();
});

afterEach(() => {
  delete process.env.ESTOQUE_PARAMS_EMPRESA_ID;
});

describe("HemovidaController params", () => {
  it("GET devolve a lista de parâmetros", async () => {
    queryParams.mockResolvedValue([atual]);
    const res = await makeApp().request("/params");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([atual]);
  });

  it("PATCH parcial mescla com o atual, grava todos os campos e devolve o DTO atualizado", async () => {
    const res = await patch("1", { estoque_ideal: 5, estoque_min: 12 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ...atual, estoque_ideal: 5, estoque_min: 12 });
    expect(updateParam).toHaveBeenCalledWith(1, {
      estoque_min: 12, estoque_emergencia: 0.5, estoque_critico_min: 1, estoque_critico_max: 2,
      estoque_alerta_min: 2, estoque_alerta_max: 3, estoque_ideal: 5,
    });
    expect(invalidateEstoqueCache).toHaveBeenCalledOnce();
  });

  it("PATCH de empresa diferente da configurada => 403", async () => {
    const res = await patch("1", { estoque_ideal: 5 }, EMPRESA_ID + 1);
    expect(res.status).toBe(403);
    expect(updateParam).not.toHaveBeenCalled();
  });

  it("PATCH sem ESTOQUE_PARAMS_EMPRESA_ID configurado => 403", async () => {
    delete process.env.ESTOQUE_PARAMS_EMPRESA_ID;
    const res = await patch("1", { estoque_ideal: 5 });
    expect(res.status).toBe(403);
    expect(updateParam).not.toHaveBeenCalled();
  });

  it("PATCH com ordem inválida => 400 INVALID_ORDER sem gravar", async () => {
    const res = await patch("1", { estoque_emergencia: 1.5 });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("INVALID_ORDER");
    expect(body.error).toMatch(/estoque_emergencia/);
    expect(updateParam).not.toHaveBeenCalled();
  });

  it("PATCH de id inexistente => 404", async () => {
    getParamById.mockResolvedValue(null);
    expect((await patch("99", { estoque_ideal: 5 })).status).toBe(404);
    expect(updateParam).not.toHaveBeenCalled();
  });

  it("PATCH com id não numérico => 404", async () => {
    expect((await patch("abc", { estoque_ideal: 5 })).status).toBe(404);
  });

  it("UPDATE sem linha afetada => 404", async () => {
    updateParam.mockResolvedValue(false);
    expect((await patch("1", { estoque_ideal: 5 })).status).toBe(404);
  });

  it.each([
    ["corpo vazio", {}],
    ["campo imutável", { grupoabo: "B" }],
    ["campo desconhecido", { foo: 1 }],
    ["string em vez de número", { estoque_ideal: "5" }],
    ["negativo", { estoque_ideal: -1 }],
    ["estoque_min fracionário", { estoque_min: 1.5 }],
    ["acima de decimal(12,8)", { estoque_ideal: 10000 }],
  ])("PATCH inválido (%s) => 400 VALIDATION_ERROR", async (_label, body) => {
    const res = await patch("1", body);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("VALIDATION_ERROR");
    expect(updateParam).not.toHaveBeenCalled();
  });

  it("PATCH com JSON malformado => 400 INVALID_JSON", async () => {
    const res = await patch("1", "{");
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("INVALID_JSON");
  });
});
