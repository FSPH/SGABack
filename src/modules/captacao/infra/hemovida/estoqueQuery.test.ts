import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EstoqueParamDto } from "../../domain/estoqueParams.ts";

const queryVwestoque = vi.fn();
const queryParamsPg = vi.fn();
vi.mock("./hemovidaEstoqueQuery.ts", () => ({ queryVwestoque }));
vi.mock("./HemovidaEstoqueParamRepository.ts", () => ({ queryParamsPg }));

const { queryEstoque, invalidateEstoqueCache } = await import("./estoqueQuery.ts");

const param = (grupoabo: string, fatorrh: string, ideal = 11): EstoqueParamDto => ({
  id_param: 1, grupoabo, fatorrh, estoque_min: 1, estoque_emergencia: 0, estoque_critico_min: 1, estoque_critico_max: 5,
  estoque_alerta_min: 6, estoque_alerta_max: 10, estoque_ideal: ideal,
});

beforeEach(() => {
  invalidateEstoqueCache();
  queryVwestoque.mockReset().mockResolvedValue([{ grupoabo: "A ", fatorrh: "POS", bolsas: 3, updated: null }]);
  queryParamsPg.mockReset().mockImplementation(async (empresaId: number) => [param("A", "+", empresaId), param("O", "-", empresaId)]);
});

describe("queryEstoque", () => {
  it("cruza as bolsas com as faixas da empresa (Rh normalizado) e lista tipos sem bolsa com 0", async () => {
    const rows = await queryEstoque(7);
    expect(queryParamsPg).toHaveBeenCalledWith(7);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ grupoabo: "A", fatorrh: "POS", estoque: 3, situacao: "CRITICO", ideal: 7 });
    expect(rows[1]).toMatchObject({ grupoabo: "O", fatorrh: "-", estoque: 0, situacao: "EMERGENCIA" });
  });

  it("cache por empresa: 2a leitura da mesma empresa não consulta; outra empresa consulta com as próprias faixas", async () => {
    await queryEstoque(7);
    await queryEstoque(7);
    expect(queryParamsPg).toHaveBeenCalledTimes(1);
    const outra = await queryEstoque(8);
    expect(queryParamsPg).toHaveBeenCalledTimes(2);
    expect(outra[0].ideal).toBe(8);
  });

  it("force ignora o cache", async () => {
    await queryEstoque(7);
    await queryEstoque(7, true);
    expect(queryParamsPg).toHaveBeenCalledTimes(2);
  });

  it("invalidateEstoqueCache(empresa) só derruba a entrada daquela empresa; sem argumento, de todas", async () => {
    await queryEstoque(7);
    await queryEstoque(8);
    invalidateEstoqueCache(7);
    await queryEstoque(7);
    await queryEstoque(8);
    expect(queryParamsPg.mock.calls.map((c) => c[0])).toEqual([7, 8, 7]);
    invalidateEstoqueCache();
    await queryEstoque(8);
    expect(queryParamsPg).toHaveBeenCalledTimes(4);
  });
});
