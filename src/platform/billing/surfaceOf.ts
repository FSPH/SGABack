/**
 * Classifica uma requisição AUTENTICADA numa superfície de cobrança (função pura, sem Hono). As superfícies `publico` e `jobs` não passam
 * por aqui: quem as usa (resolvers públicos, WebSocket, forEachEmpresa) as informa diretamente.
 *  - auth_assinatura: /api/auth/* e /api/admin/assinatura/* (login, troca de senha e a própria assinatura: sempre alcançáveis para a empresa poder pagar);
 *  - operacao: o que atende pessoas (operador, fila, movimentar senha, liberar sala, atendimento da Captação);
 *  - admin_leitura / admin_escrita: o resto, pelo método (GET/HEAD/OPTIONS leem; POST/PUT/PATCH/DELETE escrevem). POST `.../busca` é leitura.
 */
import type { BillingSurface } from "./accessGate.ts";

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);

/** Rotas administrativas que, na prática, operam a fila/atendimento (não são cadastro). */
const ADMIN_OPERACAO: readonly RegExp[] = [
  /^\/api\/admin\/tickets\/[^/]+\/move$/,
  /^\/api\/admin\/rooms\/[^/]+\/release-occupant$/,
  /^\/api\/admin\/captacao\/agendamentos\/[^/]+\/status$/,
  /^\/api\/admin\/captacao\/agendamentos\/dia\/busca$/,
];

export function surfaceOf(method: string, rawPath: string): BillingSurface {
  const path = rawPath.length > 1 ? rawPath.replace(/\/+$/, "") : rawPath;
  if (under(path, "/api/auth") || under(path, "/api/admin/assinatura")) return "auth_assinatura";
  if (under(path, "/api/operator") || under(path, "/api/tickets") || under(path, "/api/services")) return "operacao";
  if (ADMIN_OPERACAO.some((re) => re.test(path))) return "operacao";
  const read = READ_METHODS.has(method.toUpperCase()) || (method.toUpperCase() === "POST" && path.endsWith("/busca"));
  return read ? "admin_leitura" : "admin_escrita";
}
