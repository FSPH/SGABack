import type { Context } from "hono";

/**
 * Extrai o identificador numérico de um objeto `user` do barramento. Ausente, não numérico, vazio, 0 ou
 * negativo => null (nunca um id falso: a trilha de auditoria depende disso).
 */
export function getUserIdFromUser(user: any): number | null {
  if (!user) return null;
  const rawId = user.id ?? user.user ?? user.username;
  if (rawId == null || (typeof rawId === "string" && rawId.trim() === "")) return null;
  const id = Number(rawId);
  return Number.isFinite(id) && id > 0 ? id : null;
}

/**
 * Extrai o identificador numérico do operador do contexto autenticado.
 * @param c Contexto da requisição
 * @returns ID numérico do operador ou null
 */
export function getOperatorId(c: Context): number | null {
  return getUserIdFromUser(c.get("user"));
}
