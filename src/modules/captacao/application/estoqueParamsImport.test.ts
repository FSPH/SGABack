import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock } from "../../../test/prismaMock.ts";

const upsertParamPg = vi.fn();
vi.mock("../infra/hemovida/HemovidaEstoqueParamRepository.ts", () => ({ upsertParamPg }));

let prismaMock: any = createPrismaMock();
vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));

const { planEstoqueParamsImport, importEstoqueParams } = await import("./estoqueParamsImport.ts");

/** Linha como o mysql2 devolve: DECIMAL(12,8) em string. */
const legado = (grupoabo: string, fatorrh: string, over: Record<string, unknown> = {}) => ({
  grupoabo, fatorrh, estoque_min: 10,
  estoque_emergencia: "0.50000000", estoque_critico_min: "1.00000000", estoque_critico_max: "2.00000000",
  estoque_alerta_min: "2.00000000", estoque_alerta_max: "3.00000000", estoque_ideal: "4.00000000",
  ...over,
});

const valores = { estoque_min: 10, estoque_emergencia: 0.5, estoque_critico_min: 1, estoque_critico_max: 2, estoque_alerta_min: 2, estoque_alerta_max: 3, estoque_ideal: 4 };

beforeEach(() => {
  upsertParamPg.mockReset();
  prismaMock = createPrismaMock();
});

describe("planEstoqueParamsImport", () => {
  it("normaliza grupo (trim) e Rh (P/N/POS => +/-) e converte os decimais em number", () => {
    const plan = planEstoqueParamsImport([legado("A ", "P"), legado("ab", "N"), legado("O", "POS")]);
    expect(plan.items).toEqual([
      { grupoabo: "A", fatorrh: "+", values: valores },
      { grupoabo: "AB", fatorrh: "-", values: valores },
      { grupoabo: "O", fatorrh: "+", values: valores },
    ]);
    expect(plan.arredondados).toEqual([]);
    expect(plan.rejeitados).toEqual([]);
  });

  it("arredonda para 2 casas (e estoque_min para inteiro), registrando cada arredondamento", () => {
    const plan = planEstoqueParamsImport([legado("B", "+", { estoque_ideal: "4.12345678", estoque_min: "10.6" })]);
    expect(plan.items[0].values).toMatchObject({ estoque_ideal: 4.12, estoque_min: 11 });
    expect(plan.arredondados).toEqual(["B+ estoque_min: 10.6 -> 11", "B+ estoque_ideal: 4.12345678 -> 4.12"]);
  });

  it.each([
    ["tipo desconhecido", legado("X", "+"), /tipo desconhecido/],
    ["Rh desconhecido", legado("A", "?"), /tipo desconhecido/],
    ["valor negativo", legado("A", "+", { estoque_ideal: "-1" }), /estoque_ideal inválido/],
    ["valor nulo", legado("A", "+", { estoque_min: null }), /estoque_min inválido/],
    ["lixo", legado("A", "+", { estoque_alerta_max: "abc" }), /estoque_alerta_max inválido/],
    ["fora de ordem", legado("A", "+", { estoque_emergencia: "1.5" }), /^estoque_emergencia \(1\.5\) deve ser/],
  ])("rejeita %s (o CHECK do banco recusaria), sem gravar", (_l, row, motivo) => {
    const plan = planEstoqueParamsImport([row]);
    expect(plan.items).toEqual([]);
    expect(plan.rejeitados).toHaveLength(1);
    expect(plan.rejeitados[0].motivo).toMatch(motivo);
  });

  it("tipo duplicado (P e + do mesmo grupo): mantém a primeira e rejeita a segunda", () => {
    const plan = planEstoqueParamsImport([legado("A", "P"), legado("A", "+", { estoque_ideal: "9" })]);
    expect(plan.items).toHaveLength(1);
    expect(plan.items[0].values.estoque_ideal).toBe(4);
    expect(plan.rejeitados).toEqual([{ linha: "A+", motivo: expect.stringMatching(/duplicado/) }]);
  });
});

describe("planEstoqueParamsImport (bordas)", () => {
  it("tabela legada vazia => plano vazio", () => {
    expect(planEstoqueParamsImport([])).toEqual({ items: [], arredondados: [], rejeitados: [] });
  });

  it("coluna ausente (undefined) => rejeitada com o nome do campo", () => {
    const { estoque_alerta_min: _omit, ...semCampo } = legado("B", "-");
    const plan = planEstoqueParamsImport([semCampo as never]);
    expect(plan.items).toEqual([]);
    expect(plan.rejeitados).toEqual([{ linha: "B-", motivo: "estoque_alerta_min inválido (undefined)" }]);
  });

  it("grupo/Rh nulos => linha '(vazio)' rejeitada como tipo desconhecido", () => {
    const plan = planEstoqueParamsImport([legado(null as never, null as never)]);
    expect(plan.rejeitados).toEqual([{ linha: "(vazio)", motivo: expect.stringMatching(/tipo desconhecido/) }]);
  });

  it("duplicata cuja 1a ocorrência é inválida: a 2a (válida) é aceita, não marcada como duplicada", () => {
    const plan = planEstoqueParamsImport([legado("O", "N", { estoque_ideal: "-5" }), legado("O", "-", { estoque_ideal: "8" })]);
    expect(plan.items).toEqual([{ grupoabo: "O", fatorrh: "-", values: { ...valores, estoque_ideal: 8 } }]);
    expect(plan.rejeitados).toEqual([{ linha: "O-", motivo: expect.stringMatching(/estoque_ideal inválido/) }]);
  });

  it("arredondamento que empata faixas vizinhas continua válido (ordem é <=)", () => {
    const plan = planEstoqueParamsImport([legado("A", "+", { estoque_critico_max: "2.00400000", estoque_alerta_min: "2.00100000" })]);
    expect(plan.rejeitados).toEqual([]);
    expect(plan.items[0].values).toMatchObject({ estoque_critico_max: 2, estoque_alerta_min: 2 });
    expect(plan.arredondados).toHaveLength(2);
  });

  it("8 tipos válidos + 1 inválido: aceita os 8, rejeita só o inválido (sem gravar pela metade)", () => {
    const tipos = ["A", "B", "AB", "O"].flatMap((g) => [legado(g, "P"), legado(g, "N")]);
    const plan = planEstoqueParamsImport([...tipos, legado("A", "+", { estoque_ideal: "abc" })]);
    expect(plan.items).toHaveLength(8);
    expect(plan.rejeitados).toHaveLength(1);
  });
});

describe("importEstoqueParams", () => {
  it("plano sem itens => não grava nada e devolve 0", async () => {
    expect(await importEstoqueParams(5, planEstoqueParamsImport([legado("Z", "+")]))).toBe(0);
    expect(upsertParamPg).not.toHaveBeenCalled();
  });

  it("falha do banco no upsert propaga (o script sai com código 1)", async () => {
    upsertParamPg.mockRejectedValueOnce(new Error("boom"));
    await expect(importEstoqueParams(5, planEstoqueParamsImport([legado("A", "P")]))).rejects.toThrow("boom");
  });

  it("faz upsert de cada item válido na empresa e devolve quantos gravou", async () => {
    const plan = planEstoqueParamsImport([legado("A", "P"), legado("O", "N"), legado("Z", "+")]);
    expect(await importEstoqueParams(5, plan)).toBe(2);
    expect(upsertParamPg.mock.calls).toEqual([
      [5, "A", "+", valores, prismaMock],
      [5, "O", "-", valores, prismaMock],
    ]);
  });
});
