import { describe, it, expect } from "vitest";
import { resolvePriorityInfo, type PriorityCatalog } from "./priorityInfo.ts";

const catalog: PriorityCatalog = new Map([["idoso", { name: "Idoso", emoji: "👵" }]]);

describe("resolvePriorityInfo", () => {
  it("usa nome e emoji do catálogo", () => {
    expect(resolvePriorityInfo({ isPriority: true, priorityType: "idoso" }, catalog)).toEqual({
      priority_type: "idoso", priority_name: "Idoso", priority_emoji: "👵",
    });
  });
  it("tipo desconhecido cai no código; scheduled vira Agendado", () => {
    expect(resolvePriorityInfo({ isPriority: true, priorityType: "x" }, catalog).priority_name).toBe("x");
    expect(resolvePriorityInfo({ isPriority: true, priorityType: "scheduled" }, catalog).priority_name).toBe("Agendado");
  });
  it("senha normal ou prioritária sem tipo não tem nome", () => {
    expect(resolvePriorityInfo({ isPriority: false, priorityType: null }, catalog)).toEqual({
      priority_type: null, priority_name: null, priority_emoji: null,
    });
    expect(resolvePriorityInfo({ isPriority: true, priorityType: null }, catalog).priority_name).toBeNull();
  });
});
