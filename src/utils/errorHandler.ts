import type { Context } from "hono";
import { redactSensitive } from "./logRedact.ts";

/** Rotas com dado pessoal do doador: nem o log nem a resposta trazem a mensagem crua do erro. */
const SENSITIVE_PATH_RE = /^\/api\/(public|admin)\/captacao(\/|$)/;

/**
 * Em rotas sensíveis loga só nome (+ código Prisma): mensagens do Prisma carregam os argumentos da query
 * (valores do doador) e o `meta`; o path é logado com o token do doador redigido, sem query string.
 */
function describeSensitive(err: Error): string {
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && /^P\d{4}$/.test(code) ? `${err.name} ${code}` : err.name;
}

/** Handler global de erros: em produção não vaza a mensagem interna (só é logada). */
export function errorHandler(err: Error, c: Context) {
  if (SENSITIVE_PATH_RE.test(c.req.path)) {
    console.error(`❌ [API Error] ${c.req.method} ${redactSensitive(c.req.path)}: ${describeSensitive(err)}`);
    return c.json({ success: false, error: "Erro interno do servidor", code: "INTERNAL_ERROR" }, 500);
  }
  console.error(`❌ [API Error] ${c.req.method} ${c.req.url}: ${err.message}`);
  const message = process.env.NODE_ENV === "production" ? "Erro interno do servidor" : err.message;
  return c.json({ success: false, error: message }, 500);
}
