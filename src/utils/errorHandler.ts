import type { Context } from "hono";

/** Handler global de erros: em produção não vaza a mensagem interna (só é logada). */
export function errorHandler(err: Error, c: Context) {
  console.error(`❌ [API Error] ${c.req.method} ${c.req.url}: ${err.message}`);
  const message = process.env.NODE_ENV === "production" ? "Erro interno do servidor" : err.message;
  return c.json({ success: false, error: message }, 500);
}
