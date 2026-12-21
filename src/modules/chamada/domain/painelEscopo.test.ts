import { describe, expect, it } from "vitest";
import { etapasExclusivas, foraDeSalasExclusivas } from "./painelEscopo.ts";

describe("foraDeSalasExclusivas", () => {
  it("sem salas exclusivas não filtra", () => {
    expect(foraDeSalasExclusivas([])).toEqual({});
  });
  it("tira as salas exclusivas mas mantém ticket sem sala", () => {
    expect(foraDeSalasExclusivas([3, 5])).toEqual({ AND: [{ OR: [{ roomId: null }, { roomId: { notIn: [3, 5] } }] }] });
  });
});

describe("etapasExclusivas", () => {
  const donas = new Set([10, 11]);
  it("só conta a etapa cujas salas são todas exclusivas", () => {
    const m = etapasExclusivas(
      [
        { workflowId: 1, stepOrder: 1, roomIds: [10] },
        { workflowId: 1, stepOrder: 2, roomIds: [10, 99] },
        { workflowId: 1, stepOrder: 3, roomIds: [] },
        { workflowId: 2, stepOrder: 1, roomIds: [10, 11] },
      ],
      donas,
    );
    expect([...(m.get(1) ?? [])]).toEqual([1]);
    expect([...(m.get(2) ?? [])]).toEqual([1]);
  });
});
