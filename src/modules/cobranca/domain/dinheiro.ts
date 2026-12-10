/**
 * Dinheiro (puro): SEMPRE centavos inteiros (BRL), nunca float. `Centavos` é um tipo "marcado": só se obtém por `centavos()`/`precoEmCentavos()`,
 * que validam a faixa, então o resto do código não revalida.
 */
export type Centavos = number & { readonly __brand: "Centavos" };

/** Teto de um preço mensal: R$ 999.999,99 (cabe folgado em INTEGER e barra erro de digitação em reais x centavos). */
export const PRECO_MAXIMO_CENTAVOS = 99_999_999;

export class DinheiroInvalidoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DinheiroInvalidoError";
  }
}

/** Valor monetário: inteiro seguro >= 0. */
export function centavos(valor: number): Centavos {
  if (!Number.isSafeInteger(valor) || valor < 0) throw new DinheiroInvalidoError("Valor deve ser um inteiro de centavos maior ou igual a zero");
  return valor as Centavos;
}

/** Preço de módulo: inteiro de centavos, 1 .. PRECO_MAXIMO_CENTAVOS (espelha o CHECK amount_cents > 0 do banco). */
export function precoEmCentavos(valor: number): Centavos {
  if (!Number.isSafeInteger(valor) || valor <= 0) throw new DinheiroInvalidoError("Preço deve ser um inteiro de centavos maior que zero");
  if (valor > PRECO_MAXIMO_CENTAVOS) throw new DinheiroInvalidoError("Preço acima do máximo permitido");
  return valor as Centavos;
}
