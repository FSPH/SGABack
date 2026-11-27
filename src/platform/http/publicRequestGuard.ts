import type { MiddlewareHandler } from "hono";
import { isAllowedPublicOrigin } from "./publicCors.ts";

/**
 * Guarda dos POSTs públicos da Captação (agendar, confirmar, cancelar, excluir por token):
 * - Content-Type precisa ser application/json (senão 415). Formulário HTML e `fetch` "simples"
 *   (text/plain, x-www-form-urlencoded, multipart) não disparam preflight de CORS; exigir JSON obriga o
 *   navegador de outra origem a passar pelo preflight, que o CORS público recusa.
 * - Com header Origin (todo navegador manda em POST), ele precisa estar em CAPTACAO_PUBLIC_ORIGINS (senão
 *   403): o CORS só esconde a resposta, não impede o efeito. Sem Origin (curl, servidor) segue, e o rate
 *   limit vale. Mesma regra do CORS público (platform/http/publicCors.ts): sem a env, fora de produção aceita
 *   qualquer origem (dev local) e em produção nenhuma.
 */
export const publicPostGuard: MiddlewareHandler = async (c, next) => {
  const origin = c.req.header("origin");
  if (origin !== undefined && !isAllowedPublicOrigin(origin)) {
    return c.json({ error: "Origem não permitida", code: "FORBIDDEN_ORIGIN" }, 403);
  }
  const mediaType = (c.req.header("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (mediaType !== "application/json") {
    return c.json({ error: "Envie o corpo como application/json", code: "UNSUPPORTED_MEDIA_TYPE" }, 415);
  }
  return next();
};
