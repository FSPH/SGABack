import type { Context } from "hono";
import { redactSensitive } from "./logRedact.ts";
import { ClientError } from "./clientError.ts";
import { prismaCode } from "../db/prismaErrors.ts";
import { TenantContextError } from "../tenant/tenantContext.ts";

/**
 * Rotas com dado pessoal do doador ou credenciais (identidade: hash de senha, e-mail; webhooks: segredo na querystring, telefone e
 * texto do doador no corpo): nem o log nem a resposta trazem a mensagem crua do erro (as do Prisma carregam os argumentos da query).
 */
const SENSITIVE_PATH_RE = /^\/api\/(?:(?:public|admin)\/captacao|auth|platform|webhooks|admin\/(?:usuarios|roles|permissoes|auditoria))(\/|$)/;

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
  // Erros do cliente (referência inválida/outra empresa, não encontrado): 4xx com código, sem vazar detalhe interno.
  if (err instanceof ClientError) return c.json({ success: false, error: err.message, code: err.code }, err.status);
  // Rota de negócio sem empresa no contexto (ex.: super-admin fora das rotas de plataforma, ou rota pública que não resolveu o tenant):
  // fail-closed com resposta genérica (sem detalhe do contexto). Autenticado => 403; sem autenticação => 401.
  if (err instanceof TenantContextError) {
    console.error(`❌ [API Error] ${c.req.method} ${redactSensitive(c.req.path)}: ${err.name}`);
    return c.get("auth") ? c.json({ success: false, error: "Acesso negado", code: "FORBIDDEN" }, 403) : c.json({ success: false, error: "Não autenticado", code: "UNAUTHENTICATED" }, 401);
  }
  // Prisma P2025 (update/delete de registro inexistente — inclusive o que pertence a OUTRA empresa e o filtro de tenant escondeu): 404.
  if (prismaCode(err) === "P2025") return c.json({ success: false, error: "Registro não encontrado", code: "NOT_FOUND" }, 404);
  if (SENSITIVE_PATH_RE.test(c.req.path)) {
    // Erros não-Prisma: loga só os frames do stack (sem a 1ª linha "Nome: mensagem", que pode conter dados pessoais).
    // Erros Prisma (P-code ou nome "Prisma*"): a mensagem carrega args da query — só nome+código vão ao log.
    const isPrismaErr = !!prismaCode(err) || err.name.includes("Prisma");
    if (!isPrismaErr && err.stack) {
      const frames = err.stack.split("\n").slice(1).join("\n");
      if (frames) console.error(`[stack] ${err.name}\n${frames}`);
    }
    console.error(`❌ [API Error] ${c.req.method} ${redactSensitive(c.req.path)}: ${describeSensitive(err)}`);
    return c.json({ success: false, error: "Erro interno do servidor", code: "INTERNAL_ERROR" }, 500);
  }
  // URL redigida também aqui: protege segredos/tokens em querystring de rotas que ainda não estejam em SENSITIVE_PATH_RE.
  console.error(`❌ [API Error] ${c.req.method} ${redactSensitive(c.req.url)}: ${err.message}`);
  const message = process.env.NODE_ENV === "production" ? "Erro interno do servidor" : err.message;
  return c.json({ success: false, error: message }, 500);
}
