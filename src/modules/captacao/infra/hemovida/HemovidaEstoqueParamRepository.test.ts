import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { createPrismaMock } from "../../../../test/prismaMock.ts";

let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));

const { queryParamsPg, getParamByIdPg, updateParamPg, upsertParamPg } = await import("./HemovidaEstoqueParamRepository.ts");

const EMPRESA = 4;

const row = {
  id: 3, empresaOperadoraId: EMPRESA, grupoabo: "A", fatorrh: "+", estoqueMin: 12,
  estoqueEmergencia: new Prisma.Decimal("0.50"), estoqueCriticoMin: new Prisma.Decimal("1.00"), estoqueCriticoMax: new Prisma.Decimal("2.25"),
  estoqueAlertaMin: new Prisma.Decimal("2.50"), estoqueAlertaMax: new Prisma.Decimal("3.00"), estoqueIdeal: new Prisma.Decimal("4.10"),
  atualizadoEm: new Date(),
};

const dto = {
  id_param: 3, grupoabo: "A", fatorrh: "+", estoque_min: 12,
  estoque_emergencia: 0.5, estoque_critico_min: 1, estoque_critico_max: 2.25,
  estoque_alerta_min: 2.5, estoque_alerta_max: 3, estoque_ideal: 4.1,
};

beforeEach(() => {
  prismaMock = createPrismaMock();
});

describe("HemovidaEstoqueParamRepository", () => {
  it("queryParamsPg: empresa já semeada => não cria; lista da empresa ordenada, Decimal vira number e id vira id_param", async () => {
    prismaMock.hemovidaEstoqueParam.count.mockResolvedValue(8);
    prismaMock.hemovidaEstoqueParam.findMany.mockResolvedValue([row]);
    expect(await queryParamsPg(EMPRESA)).toEqual([dto]);
    expect(prismaMock.hemovidaEstoqueParam.count).toHaveBeenCalledWith({ where: { empresaOperadoraId: EMPRESA } });
    expect(prismaMock.hemovidaEstoqueParam.createMany).not.toHaveBeenCalled();
    expect(prismaMock.hemovidaEstoqueParam.findMany).toHaveBeenCalledWith({
      where: { empresaOperadoraId: EMPRESA },
      orderBy: [{ grupoabo: "asc" }, { fatorrh: "asc" }],
    });
  });

  it("queryParamsPg: empresa sem as 8 linhas => semeia os 8 tipos com os defaults (skipDuplicates)", async () => {
    prismaMock.hemovidaEstoqueParam.count.mockResolvedValue(3);
    await queryParamsPg(EMPRESA);
    const arg = prismaMock.hemovidaEstoqueParam.createMany.mock.calls[0][0];
    expect(arg.skipDuplicates).toBe(true);
    expect(arg.data.map((d: any) => `${d.grupoabo}${d.fatorrh}`)).toEqual(["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"]);
    expect(arg.data[0]).toEqual({
      empresaOperadoraId: EMPRESA, grupoabo: "A", fatorrh: "+",
      estoqueMin: 1, estoqueEmergencia: 0, estoqueCriticoMin: 1, estoqueCriticoMax: 5,
      estoqueAlertaMin: 6, estoqueAlertaMax: 10, estoqueIdeal: 11,
    });
  });

  it.each([
    [0, true],
    [3, true],
    [7, true],
    [8, false],
    [9, false],
  ])("queryParamsPg: com %i linhas existentes => semeia? %s", async (existentes, semeia) => {
    prismaMock.hemovidaEstoqueParam.count.mockResolvedValue(existentes);
    await queryParamsPg(EMPRESA);
    expect(prismaMock.hemovidaEstoqueParam.createMany).toHaveBeenCalledTimes(semeia ? 1 : 0);
    if (semeia) expect(prismaMock.hemovidaEstoqueParam.createMany.mock.calls[0][0].data.every((d: any) => d.empresaOperadoraId === EMPRESA)).toBe(true);
    expect(prismaMock.hemovidaEstoqueParam.findMany).toHaveBeenCalledTimes(1);
  });

  it("getParamByIdPg: filtra por id E empresa; inexistente => null", async () => {
    prismaMock.hemovidaEstoqueParam.findFirst.mockResolvedValueOnce(row);
    expect(await getParamByIdPg(EMPRESA, 3)).toEqual(dto);
    expect(prismaMock.hemovidaEstoqueParam.findFirst).toHaveBeenCalledWith({ where: { id: 3, empresaOperadoraId: EMPRESA } });
    expect(await getParamByIdPg(EMPRESA, 99)).toBeNull();
  });

  it("updateParamPg: grava todos os campos editáveis na linha da empresa; count 0 => false", async () => {
    const body = { estoque_min: 2, estoque_emergencia: 0, estoque_critico_min: 1, estoque_critico_max: 2, estoque_alerta_min: 3, estoque_alerta_max: 4, estoque_ideal: 5.25 };
    prismaMock.hemovidaEstoqueParam.updateMany.mockResolvedValueOnce({ count: 1 });
    expect(await updateParamPg(EMPRESA, 3, body)).toBe(true);
    expect(prismaMock.hemovidaEstoqueParam.updateMany).toHaveBeenCalledWith({
      where: { id: 3, empresaOperadoraId: EMPRESA },
      data: { estoqueMin: 2, estoqueEmergencia: 0, estoqueCriticoMin: 1, estoqueCriticoMax: 2, estoqueAlertaMin: 3, estoqueAlertaMax: 4, estoqueIdeal: 5.25 },
    });
    expect(await updateParamPg(EMPRESA, 99, body)).toBe(false);
  });

  it("upsertParamPg: chave (empresa, grupo, fator); cria com a empresa e atualiza só as faixas", async () => {
    const body = { estoque_min: 2, estoque_emergencia: 0, estoque_critico_min: 1, estoque_critico_max: 2, estoque_alerta_min: 3, estoque_alerta_max: 4, estoque_ideal: 5 };
    await upsertParamPg(EMPRESA, "AB", "-", body);
    const data = { estoqueMin: 2, estoqueEmergencia: 0, estoqueCriticoMin: 1, estoqueCriticoMax: 2, estoqueAlertaMin: 3, estoqueAlertaMax: 4, estoqueIdeal: 5 };
    expect(prismaMock.hemovidaEstoqueParam.upsert).toHaveBeenCalledWith({
      where: { empresaOperadoraId_grupoabo_fatorrh: { empresaOperadoraId: EMPRESA, grupoabo: "AB", fatorrh: "-" } },
      create: { empresaOperadoraId: EMPRESA, grupoabo: "AB", fatorrh: "-", ...data },
      update: data,
    });
  });
});
