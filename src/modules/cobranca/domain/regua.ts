/**
 * Régua de inadimplência (pura). Dias = dias APÓS O VENCIMENTO da fatura em aberto em que a conta entra em cada degrau, ESTRITAMENTE crescentes:
 * aviso (0 = no próprio vencimento) < restrita < suspensa < cortada. `trialDays` (0 = sem trial) e `staleHours` (idade máxima de um fato
 * do Stripe antes de reverificar) completam a régua. Existe uma régua GLOBAL (completa) e, opcionalmente, um override por empresa em que
 * cada campo ausente (null/undefined) herda do global: `resolverRegua` mescla campo a campo e valida o RESULTADO.
 */
export interface Regua {
  readonly trialDays: number;
  readonly diasAviso: number;
  readonly diasRestrita: number;
  readonly diasSuspensa: number;
  readonly diasCortada: number;
  readonly staleHours: number;
}

/** Override: qualquer subconjunto dos campos (null/undefined = herda). */
export type ReguaParcial = { readonly [K in keyof Regua]?: number | null };

/** Padrão semeado na migration 20261218000003 (um teste estático garante a igualdade). */
export const REGUA_PADRAO: Regua = { trialDays: 14, diasAviso: 0, diasRestrita: 10, diasSuspensa: 30, diasCortada: 60, staleHours: 48 };

export const CAMPOS_REGUA = ["trialDays", "diasAviso", "diasRestrita", "diasSuspensa", "diasCortada", "staleHours"] as const satisfies readonly (keyof Regua)[];

const LIMITES: Readonly<Record<keyof Regua, readonly [min: number, max: number]>> = {
  trialDays: [0, 365],
  diasAviso: [0, 730],
  diasRestrita: [0, 730],
  diasSuspensa: [0, 730],
  diasCortada: [0, 730],
  staleHours: [1, 720],
};

const ORDEM_DEGRAUS = ["diasAviso", "diasRestrita", "diasSuspensa", "diasCortada"] as const satisfies readonly (keyof Regua)[];

export class ReguaInvalidaError extends Error {
  constructor(readonly problemas: readonly string[]) {
    super(`Régua inválida: ${problemas.join("; ")}`);
    this.name = "ReguaInvalidaError";
  }
}

/** Lista os problemas de uma régua COMPLETA (vazio = válida). Mesmas regras dos CHECKs de billing_regua. */
export function problemasDaRegua(regua: Regua): string[] {
  const problemas: string[] = [];
  for (const campo of CAMPOS_REGUA) {
    const [min, max] = LIMITES[campo];
    const v = regua[campo];
    if (!Number.isInteger(v) || v < min || v > max) problemas.push(`${campo} deve ser inteiro entre ${min} e ${max}`);
  }
  for (let i = 1; i < ORDEM_DEGRAUS.length; i++) {
    const anterior = ORDEM_DEGRAUS[i - 1];
    const atual = ORDEM_DEGRAUS[i];
    if (!(regua[anterior] < regua[atual])) problemas.push(`${atual} deve ser maior que ${anterior}`);
  }
  return problemas;
}

/** Valida e devolve a régua; lança ReguaInvalidaError com todos os problemas. */
export function validarRegua(regua: Regua): Regua {
  const problemas = problemasDaRegua(regua);
  if (problemas.length > 0) throw new ReguaInvalidaError(problemas);
  return regua;
}

/** Mescla campo a campo (override sobrescreve onde NÃO é null/undefined) e valida o resultado (ex.: override com restrita acima da suspensa global é inválido). */
export function resolverRegua(global: Regua, override?: ReguaParcial | null): Regua {
  const resolvida = { ...global } as { -readonly [K in keyof Regua]: number };
  for (const campo of CAMPOS_REGUA) {
    const valor = override?.[campo];
    if (valor !== null && valor !== undefined) resolvida[campo] = valor;
  }
  return validarRegua(resolvida);
}
