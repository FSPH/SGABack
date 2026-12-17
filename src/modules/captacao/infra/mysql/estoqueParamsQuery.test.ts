import { describe, it, expect, vi, beforeEach } from "vitest";

const query = vi.fn();
const execute = vi.fn();
vi.mock("./mysqlPool.ts", () => ({ getMysqlPool: () => ({ query, execute }) }));

const { queryParams, getParamById, updateParam } = await import("./estoqueParamsQuery.ts");

const row = {
  id_param: 1, grupoabo: "A", fatorrh: "P", estoque_min: 10,
  estoque_emergencia: "0.5", estoque_critico_min: "1", estoque_critico_max: "2",
  estoque_alerta_min: "2", estoque_alerta_max: "3", estoque_ideal: "4",
};
const update = {
  estoque_min: 11, estoque_emergencia: 0.5, estoque_critico_min: 1, estoque_critico_max: 2,
  estoque_alerta_min: 2, estoque_alerta_max: 3, estoque_ideal: 4,
};

beforeEach(() => {
  query.mockReset();
  execute.mockReset();
});

describe("estoqueParamsQuery", () => {
  it("queryParams ordena por grupo/fator e coage os decimais", async () => {
    query.mockResolvedValue([[row]]);
    const out = await queryParams();
    expect(query.mock.calls[0][0]).toBe("SELECT * FROM tb_interface_params ORDER BY grupoabo, fatorrh");
    expect(out[0].estoque_emergencia).toBe(0.5);
    expect(out[0].estoque_ideal).toBe(4);
  });

  it("getParamById usa placeholder e devolve null se não existe", async () => {
    query.mockResolvedValueOnce([[row]]).mockResolvedValueOnce([[]]);
    expect((await getParamById(1))?.id_param).toBe(1);
    expect(query.mock.calls[0]).toEqual(["SELECT * FROM tb_interface_params WHERE id_param = ?", [1]]);
    expect(await getParamById(99)).toBeNull();
  });

  it("updateParam faz UPDATE parametrizado de todos os campos editáveis (id por último)", async () => {
    execute.mockResolvedValueOnce([{ affectedRows: 1 }]).mockResolvedValueOnce([{ affectedRows: 0 }]);
    expect(await updateParam(7, update)).toBe(true);
    const [sql, values] = execute.mock.calls[0];
    expect(sql).toBe(
      "UPDATE tb_interface_params SET estoque_min = ?, estoque_emergencia = ?, estoque_critico_min = ?, estoque_critico_max = ?, " +
        "estoque_alerta_min = ?, estoque_alerta_max = ?, estoque_ideal = ? WHERE id_param = ?",
    );
    expect(values).toEqual([11, 0.5, 1, 2, 2, 3, 4, 7]);
    expect(await updateParam(8, update)).toBe(false);
  });
});
