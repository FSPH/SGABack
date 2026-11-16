import type { Context, Next } from "hono";

/** Converte um parâmetro de rota em inteiro positivo (ou null se inválido). */
export function parseId(raw: unknown): number | null {
  if (typeof raw !== "string" || !/^\d{1,9}$/.test(raw)) return null;
  const n = Number(raw);
  return n > 0 ? n : null;
}

/** Middleware factory: o parâmetro de rota `name` precisa ser inteiro positivo, senão 400 INVALID_ID. */
export function requireNumericParam(name: string) {
  return async (c: Context, next: Next) => {
    if (parseId(c.req.param(name)) === null) {
      return c.json({ error: `Parâmetro ${name} inválido`, code: "INVALID_ID" }, 400);
    }
    return next();
  };
}

/** Middleware: `:id` da rota precisa ser inteiro positivo, senão 400 (evita NaN chegando ao Prisma). */
export async function requireNumericId(c: Context, next: Next) {
  if (parseId(c.req.param("id")) === null) {
    return c.json({ error: "Parâmetro id inválido", code: "INVALID_ID" }, 400);
  }
  return next();
}
