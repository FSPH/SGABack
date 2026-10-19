import type { Context, Next } from "hono";

/** Converte um parâmetro de rota em inteiro positivo (ou null se inválido). */
export function parseId(raw: unknown): number | null {
  if (typeof raw !== "string" || !/^\d{1,9}$/.test(raw)) return null;
  const n = Number(raw);
  return n > 0 ? n : null;
}

/** Middleware: `:id` da rota precisa ser inteiro positivo, senão 400 (evita NaN chegando ao Prisma). */
export async function requireNumericId(c: Context, next: Next) {
  if (parseId(c.req.param("id")) === null) {
    return c.json({ error: "Parâmetro id inválido", code: "INVALID_ID" }, 400);
  }
  return next();
}
