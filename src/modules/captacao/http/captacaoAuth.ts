/**
 * Autorização da Captação sobre o kernel de auth (barramento): dois níveis de perfil e o guard por rota.
 * GESTÃO (`/captacao`|`/capitacao` ou administrador) acessa tudo; ATENDIMENTO (`/captacao/atendimento`) só o check-in
 * do dia. Os guards gravam o nível concedido em `captacaoLevel` no contexto.
 */
import type { Context, Next } from "hono";
import { ADMIN_ROUTES, guard, hasAnyRoute, type AdminCheck, type Check } from "../../../platform/auth/requireAdmin.ts";

/** Nível de acesso à Captação: gestão (tudo) ou atendimento (só check-in do dia). */
export type CaptacaoLevel = "gestao" | "atendimento";

export type CaptacaoCheck = AdminCheck & { level?: CaptacaoLevel };

/** Rotas de menu que dão acesso ao módulo Captação (admins mantêm acesso). */
export const CAPTACAO_ROUTES = ["/captacao", "/capitacao", ...ADMIN_ROUTES];

/** Rotas de menu do nível atendimento (check-in do dia): cadastradas no barramento como links da aplicação. */
export const CAPTACAO_ATENDIMENTO_ROUTES = ["/captacao/atendimento", "/capitacao/atendimento"];

/** Gestão: acesso completo ao módulo Captação (`/captacao`, alias `/capitacao`) ou administrador. */
export const hasCaptacaoAccess: Check<CaptacaoCheck> = async (token, user, userAgent) => {
  const r = await hasAnyRoute(CAPTACAO_ROUTES, token, user, userAgent);
  return r.admin ? { ...r, level: "gestao" } : r;
};

/** Atendimento: gestão (que também atende) ou o link `/captacao/atendimento`. O nível devolvido é o mais alto. */
export const hasCaptacaoAtendimentoAccess: Check<CaptacaoCheck> = async (token, user, userAgent) => {
  const gestao = await hasCaptacaoAccess(token, user, userAgent);
  if (gestao.admin) return gestao;
  const atendimento = await hasAnyRoute(CAPTACAO_ATENDIMENTO_ROUTES, token, user, userAgent);
  return atendimento.admin ? { ...atendimento, level: "atendimento" } : atendimento;
};

const setLevel = (c: Context, result: CaptacaoCheck) => {
  if (result.level) c.set("captacaoLevel", result.level);
};

/** Middleware: exige acesso ao módulo Captação (ou administrador). Deve vir após o authMiddleware. */
export const requireCaptacao = guard("requireCaptacao", hasCaptacaoAccess, "Acesso restrito à Captação", setLevel);

/** Middleware: exige ao menos o nível atendimento (gestão também passa). Grava `captacaoLevel` no contexto. */
export const requireCaptacaoAtendimento = guard(
  "requireCaptacaoAtendimento",
  hasCaptacaoAtendimentoAccess,
  "Acesso restrito à Captação",
  setLevel,
);

/** Rota (método + path) liberada ao nível atendimento. */
export type AttendanceRoute = { method: string; path: RegExp };

/**
 * Middleware fail-closed da Captação com dois níveis: só as rotas da allowlist exigem apenas o nível
 * atendimento; QUALQUER outra (inclusive rotas futuras) exige gestão.
 */
export function requireCaptacaoByLevel(attendanceRoutes: readonly AttendanceRoute[]) {
  return async (c: Context, next: Next) => {
    const allowed = attendanceRoutes.some((r) => r.method === c.req.method && r.path.test(c.req.path));
    return (allowed ? requireCaptacaoAtendimento : requireCaptacao)(c, next);
  };
}
