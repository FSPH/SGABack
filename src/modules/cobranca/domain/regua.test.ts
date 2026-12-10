import { describe, expect, it } from "vitest";
import { problemasDaRegua, REGUA_PADRAO, ReguaInvalidaError, resolverRegua, validarRegua, type Regua } from "./regua.ts";

const base: Regua = { trialDays: 14, diasAviso: 0, diasRestrita: 10, diasSuspensa: 30, diasCortada: 60, staleHours: 48 };

describe("validarRegua", () => {
  it("o padrão é válido (trial 14; aviso 0, restrita 10, suspensa 30, cortada 60)", () => {
    expect(validarRegua(REGUA_PADRAO)).toEqual(base);
  });

  it("trial 0 (sem trial) é válido", () => {
    expect(problemasDaRegua({ ...base, trialDays: 0 })).toEqual([]);
  });

  it.each([
    ["igual ao anterior (estrito)", { diasRestrita: 0 }],
    ["decrescente", { diasSuspensa: 5 }],
    ["cortada abaixo da suspensa", { diasCortada: 30 }],
  ])("ordem estritamente crescente: %s", (_, parcial) => {
    expect(problemasDaRegua({ ...base, ...parcial }).join(" ")).toMatch(/deve ser maior que/);
    expect(() => validarRegua({ ...base, ...parcial })).toThrow(ReguaInvalidaError);
  });

  it.each([
    { trialDays: -1 }, { trialDays: 366 }, { trialDays: 1.5 }, { staleHours: 0 }, { staleHours: 721 },
    { diasAviso: -1 }, { diasCortada: 731 }, { diasAviso: Number.NaN },
  ])("fora dos limites/inteiros: %j", (parcial) => {
    expect(problemasDaRegua({ ...base, ...parcial }).length).toBeGreaterThan(0);
  });

  it("junta todos os problemas na mensagem", () => {
    try {
      validarRegua({ ...base, trialDays: -1, diasRestrita: 0 });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ReguaInvalidaError);
      expect((e as ReguaInvalidaError).problemas).toHaveLength(2);
      expect((e as Error).message).toContain("trialDays");
    }
  });
});

describe("resolverRegua (campo a campo)", () => {
  it("sem override devolve o global", () => {
    expect(resolverRegua(base)).toEqual(base);
    expect(resolverRegua(base, null)).toEqual(base);
    expect(resolverRegua(base, {})).toEqual(base);
  });

  it("override sobrescreve só os campos presentes; null/undefined herdam; 0 é valor (não herda)", () => {
    expect(resolverRegua(base, { trialDays: 0, diasRestrita: 15, diasSuspensa: null, diasCortada: undefined })).toEqual({ ...base, trialDays: 0, diasRestrita: 15 });
  });

  it("valida o RESULTADO mesclado (override isolado pode quebrar a ordem com o global)", () => {
    expect(() => resolverRegua(base, { diasRestrita: 40 })).toThrow(ReguaInvalidaError);
    expect(resolverRegua(base, { diasRestrita: 40, diasSuspensa: 50 })).toMatchObject({ diasRestrita: 40, diasSuspensa: 50, diasCortada: 60 });
  });

  it("não altera o global recebido", () => {
    const global = { ...base };
    resolverRegua(global, { trialDays: 3 });
    expect(global).toEqual(base);
  });
});
