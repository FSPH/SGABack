import type { Context } from "hono";
import { z, ZodError } from "zod";
import type { AuthContext } from "../../../platform/auth/authPort.ts";
import { CobrancaError, type CobrancaErrorKind } from "../domain/errors.ts";

const STATUS: Record<CobrancaErrorKind, 400 | 404 | 409 | 422 | 502 | 503> = { validation: 400, not_found: 404, conflict: 409, invalid: 422, upstream: 502, unavailable: 503 };

/** Envolve um handler: CobrancaError vira {error,message,code} com o status do kind; erro do zod vira 400. */
export const h = (fn: (c: Context) => Promise<Response>) => async (c: Context): Promise<Response> => {
  try {
    return await fn(c);
  } catch (e) {
    if (e instanceof CobrancaError) return c.json({ error: e.message, message: e.message, code: e.code }, STATUS[e.kind]);
    if (e instanceof ZodError) {
      return c.json({ error: "Dados inválidos", message: "Dados inválidos", code: "VALIDATION", details: e.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, 400);
    }
    throw e;
  }
};

/** Lê e valida o corpo JSON (ausente/inválido => 400 via ZodError). O tipo de saída é declarado por quem chama (strict=false no tsconfig enfraquece o z.infer). */
export async function parseBody<T>(c: Context, schema: z.ZodTypeAny): Promise<T> {
  const raw = await c.req.json().catch(() => undefined);
  return schema.parse(raw) as T;
}

export const authOf = (c: Context): AuthContext => c.get("auth") as AuthContext;
