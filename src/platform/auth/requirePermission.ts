/**
 * Guards por permissão do catálogo (substituem, ao fim da migração, requireAdmin/requireAppAccess/requireAdminUnlessPublicRead/
 * captacaoAuth). Lêem o AuthContext gravado pelo authMiddleware (c.get("auth")); fail-closed: sem contexto 401, fonte de permissões
 * fora 503, permissão ausente 403. Super-admin NÃO tem atalho: só passa onde a permissão estiver no seu contexto.
 */
import type { Context, Next } from "hono";
import { AuthUnavailableError, type AuthContext } from "./authPort.ts";

export const UNAUTHENTICATED_MESSAGE = "No token provided";
export const UNAVAILABLE_MESSAGE = "Serviço de autenticação indisponível.";
export const FORBIDDEN_MESSAGE = "Sem permissão para esta operação";

/** Respostas de negação compartilhadas com o guard legado (requireAdmin.ts): um só formato de 401/403/503. */
export const deny = {
  unauthenticated: (c: Context) => c.json({ error: UNAUTHENTICATED_MESSAGE, message: UNAUTHENTICATED_MESSAGE }, 401),
  unavailable: (c: Context, label: string, e: unknown) => {
    console.error(`[${label}] fonte de autenticação indisponível: ${e instanceof Error ? e.message : String(e)}`);
    return c.json({ error: UNAVAILABLE_MESSAGE, message: UNAVAILABLE_MESSAGE }, 503);
  },
  forbidden: (c: Context, label: string, message: string, who: unknown, reason?: string) => {
    console.warn(`[${label}] acesso negado user=${who ?? "?"}: ${reason ?? message}`);
    return c.json({ error: message, message }, 403);
  },
};

async function permissionsOf(auth: AuthContext): Promise<ReadonlySet<string>> {
  return auth.loadPermissions ? auth.loadPermissions() : auth.permissions;
}

function build(label: string, keys: readonly string[], mode: "any" | "all") {
  if (keys.length === 0) throw new Error(`${label}: informe ao menos uma permissão`);
  return async (c: Context, next: Next) => {
    const auth = c.get("auth") as AuthContext | undefined;
    if (!auth) return deny.unauthenticated(c);

    let granted: ReadonlySet<string>;
    try {
      granted = await permissionsOf(auth);
    } catch (e) {
      if (e instanceof AuthUnavailableError) return deny.unavailable(c, label, e);
      throw e;
    }

    const ok = mode === "any" ? keys.some((k) => granted.has(k)) : keys.every((k) => granted.has(k));
    if (!ok) return deny.forbidden(c, label, FORBIDDEN_MESSAGE, auth.userId, `exige ${mode === "any" ? "alguma de" : "todas de"} ${keys.join(", ")}`);
    return next();
  };
}

/** Exige a permissão `key`. Deve vir após o authMiddleware. */
export const requirePermission = (key: string) => build(`requirePermission(${key})`, [key], "all");

/** Exige ao menos UMA das permissões. */
export const requireAnyPermission = (...keys: string[]) => build("requireAnyPermission", keys, "any");

/** Exige TODAS as permissões. */
export const requireAllPermissions = (...keys: string[]) => build("requireAllPermissions", keys, "all");

/**
 * Consulta pontual (dentro de um handler): o chamador autenticado tem a permissão `key`? Fail-closed: sem AuthContext, fonte de
 * permissões indisponível ou qualquer erro => false (nunca concede por falha). Para decisões de comportamento (ex.: admin entra como
 * ocupante extra de sala lotada); o controle de acesso da rota continua sendo requirePermission.
 */
export async function hasPermission(c: Context, key: string): Promise<boolean> {
  const auth = c.get("auth") as AuthContext | undefined;
  if (!auth) return false;
  try {
    return (await permissionsOf(auth)).has(key);
  } catch (e) {
    console.error(`[hasPermission] ${key}: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/**
 * Passa se QUALQUER uma das alternativas estiver satisfeita; cada alternativa é uma lista de chaves que o chamador precisa ter TODAS
 * (ex.: `requireAnyOfSets(["cadastros.unidades.ler"], ["app.acessar", "admin.referencias.ler"])`). Mesmos 401/403/503.
 */
export const requireAnyOfSets = (...alternatives: ReadonlyArray<readonly string[]>) => {
  if (alternatives.length === 0 || alternatives.some((a) => a.length === 0)) throw new Error("requireAnyOfSets: informe alternativas não vazias");
  return async (c: Context, next: Next) => {
    const auth = c.get("auth") as AuthContext | undefined;
    if (!auth) return deny.unauthenticated(c);
    let granted: ReadonlySet<string>;
    try {
      granted = await permissionsOf(auth);
    } catch (e) {
      if (e instanceof AuthUnavailableError) return deny.unavailable(c, "requireAnyOfSets", e);
      throw e;
    }
    if (alternatives.some((set) => set.every((k) => granted.has(k)))) return next();
    return deny.forbidden(c, "requireAnyOfSets", FORBIDDEN_MESSAGE, auth.userId, `exige ${alternatives.map((a) => a.join(" + ")).join(" OU ")}`);
  };
};
