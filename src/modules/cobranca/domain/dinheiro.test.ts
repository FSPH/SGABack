import { describe, expect, it } from "vitest";
import { centavos, DinheiroInvalidoError, PRECO_MAXIMO_CENTAVOS, precoEmCentavos } from "./dinheiro.ts";

describe("centavos", () => {
  it("aceita inteiro >= 0", () => {
    expect(centavos(0)).toBe(0);
    expect(centavos(12345)).toBe(12345);
  });

  it.each([-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("rejeita %s", (v) => {
    expect(() => centavos(v)).toThrow(DinheiroInvalidoError);
  });
});

describe("precoEmCentavos", () => {
  it("aceita de 1 centavo até o máximo", () => {
    expect(precoEmCentavos(1)).toBe(1);
    expect(precoEmCentavos(PRECO_MAXIMO_CENTAVOS)).toBe(PRECO_MAXIMO_CENTAVOS);
  });

  it.each([0, -100, 9.99, NaN, PRECO_MAXIMO_CENTAVOS + 1])("rejeita %s", (v) => {
    expect(() => precoEmCentavos(v)).toThrow(DinheiroInvalidoError);
  });

  it("o máximo cabe em INTEGER do Postgres", () => {
    expect(PRECO_MAXIMO_CENTAVOS).toBeLessThan(2_147_483_647);
  });
});
