import type { Context } from "hono";

/** Limite do nome de operador (igual ao do diretório persistente). */
export const OPERATOR_NAME_MAX = 120;

/** Primeiro candidato string não vazio, aparado e truncado. */
export function firstName(candidates: unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim().slice(0, OPERATOR_NAME_MAX);
    }
  }
  return undefined;
}

/** Nome vindo só do usuário autenticado (barramento): a única fonte aceita para o diretório persistente. */
export function authenticatedOperatorName(c: Context): string | undefined {
  const user = c.get("user") as any;
  return firstName([user?.fullname, user?.displayName, user?.name]);
}
