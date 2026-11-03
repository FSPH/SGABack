/**
 * Erro de negócio do módulo Captação. Os services lançam; os controllers convertem em
 * `{ error, code, fields? }` com o status HTTP. Mensagens nunca carregam dado pessoal.
 */
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { z } from "zod";
import { zodFieldErrors } from "../shared/captacao.ts";

export class CaptacaoError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
    readonly fields?: Record<string, string>,
  ) {
    super(message);
    this.name = "CaptacaoError";
  }
}

export const validationError = (fields: Record<string, string>, message = "Dados inválidos") =>
  new CaptacaoError(400, "VALIDATION_ERROR", message, fields);

export const zodValidationError = (error: z.ZodError) => validationError(zodFieldErrors(error));

export const notFound = (message = "Não encontrado") => new CaptacaoError(404, "NOT_FOUND", message);

/** Código Prisma do erro conhecido (P2002 unique, P2003 FK, P2025 not found), ou undefined. */
export function prismaCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^P\d{4}$/.test(code) ? code : undefined;
}

/** Valida um corpo/query com zod; falha vira 400 com `fields`. */
export function parseOrThrow<S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw zodValidationError(parsed.error);
  return parsed.data;
}

/** Lê o corpo JSON; corpo ausente/malformado => 400 INVALID_JSON. */
export async function readJson(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw new CaptacaoError(400, "INVALID_JSON", "Corpo JSON inválido");
  }
}

export function errorResponse(c: Context, err: CaptacaoError) {
  return c.json({ error: err.message, code: err.code, ...(err.fields ? { fields: err.fields } : {}) }, err.status);
}

type Handler = (c: Context) => Promise<Response>;

/** Envolve um handler: CaptacaoError vira resposta; o resto segue para o errorHandler global. */
export function withCaptacaoErrors(handler: Handler): Handler {
  return async (c) => {
    try {
      return await handler(c);
    } catch (err) {
      if (err instanceof CaptacaoError) return errorResponse(c, err);
      throw err;
    }
  };
}
