import { describe, it, expect } from "vitest";
import { agregarPorTipo, normalizarRh, parseSituacao, severidade } from "./estoque.ts";
import type { EstoqueSanguineoRow } from "./estoque.ts";

type RowFields = Partial<Pick<EstoqueSanguineoRow, "grupoabo" | "fatorrh" | "estoque" | "minimo" | "ideal" | "situacao">>;
const row = (r: RowFields): EstoqueSanguineoRow =>
  ({ grupoabo: "A", fatorrh: "P", estoque: 0, minimo: null, ideal: null, situacao: null, ...r }) as EstoqueSanguineoRow;

describe("normalizarRh", () => {
  it.each([
    ["P", "+"], ["p", "+"], ["+", "+"], ["POS", "+"], ["positivo", "+"],
    ["N", "-"], ["-", "-"], [" neg ", "-"], ["Negativo", "-"],
    [" x ", "x"],
  ])("%j => %j", (raw, esperado) => expect(normalizarRh(raw)).toBe(esperado));
});

describe("parseSituacao", () => {
  it.each([
    ["Emergência", "EMERGENCIA"], ["EMERGENCIA", "EMERGENCIA"], ["emerg.", "EMERGENCIA"],
    ["Crítico", "CRITICO"], ["CRITICO", "CRITICO"], ["estoque critica", "CRITICO"],
    ["Alerta", "ALERTA"], ["alert", "ALERTA"], ["Baixo", "ALERTA"],
    ["Ideal", "IDEAL"], ["Adequado", "IDEAL"], ["OK", "IDEAL"], ["Normal", "IDEAL"],
    ["Não crítico", "ALERTA"], ["Nao critico", "ALERTA"], ["sem emergência", "ALERTA"],
    ["???", "DESCONHECIDA"], ["", "DESCONHECIDA"], [null, "DESCONHECIDA"],
  ] as const)("%j => %s", (raw, esperado) => expect(parseSituacao(raw)).toBe(esperado));
});

describe("severidade", () => {
  it("EMERGENCIA < CRITICO < ALERTA < IDEAL < DESCONHECIDA", () => {
    expect([severidade("EMERGENCIA"), severidade("CRITICO"), severidade("ALERTA"), severidade("IDEAL"), severidade("DESCONHECIDA")]).toEqual([1, 2, 3, 4, 9]);
  });
});

describe("agregarPorTipo", () => {
  it("lista vazia => vazio", () => expect(agregarPorTipo([])).toEqual([]));

  it("soma por tipo (grupo aparado + Rh normalizado), mantém a pior situação (texto original) e mínimo/ideal da 1ª linha", () => {
    const itens = agregarPorTipo([
      row({ grupoabo: "O ", fatorrh: "N", estoque: 3, minimo: 10, ideal: 20, situacao: "Ideal" }),
      row({ grupoabo: "O", fatorrh: "neg", estoque: "2" as unknown as number, minimo: 99, ideal: 99, situacao: "Crítico" }),
      row({ grupoabo: "O", fatorrh: "-", estoque: 1, situacao: "Alerta" }),
      row({ grupoabo: "AB", fatorrh: "P", estoque: 5, minimo: null, ideal: null, situacao: null }),
    ]);
    expect(itens).toEqual([
      { tipoSanguineo: "O-", grupoabo: "O", fatorrh: "-", quantidade: 6, minimo: 10, ideal: 20, situacao: "Crítico", hemocomponentes: [], cobertura: null, alertaMax: null, alertaMin: null, criticoMax: null, criticoMin: null, limiarEmergencia: null, updatedAt: null },
      { tipoSanguineo: "AB+", grupoabo: "AB", fatorrh: "+", quantidade: 5, minimo: null, ideal: null, situacao: null, hemocomponentes: [], cobertura: null, alertaMax: null, alertaMin: null, criticoMax: null, criticoMin: null, limiarEmergencia: null, updatedAt: null },
    ]);
  });

  it("empate de severidade mantém a primeira; situação conhecida vence nula", () => {
    const [item] = agregarPorTipo([
      row({ situacao: null }),
      row({ situacao: "Emergência" }),
      row({ situacao: "EMERGENCIA" }),
    ]);
    expect(item.situacao).toBe("Emergência");
  });
});
