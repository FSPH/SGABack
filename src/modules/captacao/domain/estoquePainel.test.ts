import { describe, expect, it } from "vitest";
import { agregarPorTipo, type EstoqueSanguineoRow } from "./estoque.ts";
import { montarPainel, TIPOS_PAINEL } from "./estoquePainel.ts";

const row = (grupoabo: string, fatorrh: string, situacao: string | null): EstoqueSanguineoRow => ({
  grupoabo, fatorrh, situacao, estoque: 1, minimo: null, ideal: null, updated: null,
  alerta_max: null, alerta_min: null, critico_max: null, critoco_min: null, emergencia: null, cobertura: null,
});
const LIDO = new Date("2026-12-23T18:00:00Z");

describe("montarPainel", () => {
  it("traz sempre os 8 tipos, na ordem do painel, com a situação lida", () => {
    const p = montarPainel(agregarPorTipo([row("O", "n", "EMERGENCIA"), row("A", "p", "ALERTA"), row("B", "p", "IDEAL"), row("AB", "n", "CRITICO")]), LIDO);
    expect(p.itens.map((i) => i.tipo)).toEqual([...TIPOS_PAINEL]);
    const nivel = Object.fromEntries(p.itens.map((i) => [i.tipo, i.nivel]));
    expect(nivel).toMatchObject({ "O-": "EMERGENCIA", "A+": "ALERTA", "B+": "ADEQUADO", "AB-": "CRITICO" });
    expect(p.lidoEm).toBe(LIDO);
  });
  it("tipo fora da leitura ou sem faixa cadastrada fica SEM_DADOS (nada é inventado)", () => {
    const p = montarPainel(agregarPorTipo([row("A", "p", "DESCONHECIDA")]), LIDO);
    expect(new Set(p.itens.map((i) => i.nivel))).toEqual(new Set(["SEM_DADOS"]));
  });
});
