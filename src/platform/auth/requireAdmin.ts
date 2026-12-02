import type { Context, Next } from "hono";
import { Buffer } from "buffer";
import { fetchBarramento, getBarramentoBaseUrl, isValidToken } from "./barramento.ts";
import { getUserIdFromUser } from "./operatorId.ts";

/** Id desta aplicação no barramento (mesmo valor de SGAFront/src/utils/authHelpers.ts). */
export const APP_ID = 9;
/** Rotas de menu que identificam um administrador (mesmo critério do front). */
export const ADMIN_ROUTES = ["/admin", "/administrador"];
const CACHE_TTL_MS = 60_000;

type Json = any;

export class BarramentoUnavailableError extends Error {}

export type AdminCheck = { admin: boolean; reason?: string };

/** Links de permissão do usuário no barramento (união dos grupos) + motivo quando incompleto. */
type Permissions = { links: Json[]; reason?: string };

const MAX_GROUPS = 20;
const MAX_CACHE_ENTRIES = 1000;

const cache = new Map<string, { result: Permissions; expiresAt: number }>();

function cacheGet(key: string): Permissions | null {
  const hit = cache.get(key);
  return hit && hit.expiresAt > Date.now() ? hit.result : null;
}

function cacheSet(key: string, result: Permissions) {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const now = Date.now();
    for (const [k, v] of cache) if (v.expiresAt <= now) cache.delete(k);
    // Ainda cheio: descarta a entrada mais antiga (ordem de inserção do Map)
    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }
  cache.set(key, { result, expiresAt: Date.now() + CACHE_TTL_MS });
}

/** Limpa o cache (uso em testes). */
export function clearAdminCache() {
  cache.clear();
}

/** Decodifica o payload do JWT (base64url) SEM verificar assinatura: o barramento já validou. */
export function decodeJwtPayload(token: string): Json | null {
  try {
    const part = token.split(".")[1];
    if (!part) return null;
    return JSON.parse(Buffer.from(part, "base64url").toString("utf-8"));
  } catch {
    return null;
  }
}

const toIds = (values: unknown[]): number[] => values.map((v) => Number(v)).filter(Boolean);

/** Porte de extractGroupIds do front (authPermissions.ts): mesmas chaves, em raiz ou em `.user`. */
export function extractGroupIds(src: Json): number[] {
  const direct =
    src?.groups_ids ?? src?.groupsIds ?? src?.group_ids ?? src?.groupIds ??
    src?.user?.groups_ids ?? src?.user?.groupsIds ?? src?.user?.group_ids ?? src?.user?.groupIds;
  if (Array.isArray(direct)) return toIds(direct);

  const arrayGroups = Array.isArray(src?.groups) ? src.groups : Array.isArray(src?.user?.groups) ? src.user.groups : [];
  const nested = toIds(
    arrayGroups.map((g: Json) => g?.id ?? g?.group_id ?? g?.groupId).filter(Boolean)
  );
  if (nested.length > 0) return nested;

  const single =
    src?.id_group ?? src?.group_id ?? src?.groupId ?? src?.idGroup ?? src?.id_grupo ?? src?.grupo_id ??
    src?.user?.id_group ?? src?.user?.group_id ?? src?.user?.groupId ?? src?.user?.idGroup ??
    src?.user?.id_grupo ?? src?.user?.grupo_id;
  return single ? toIds([single]) : [];
}

function normalizeRoute(value: unknown): string | null {
  const candidate =
    typeof value === "string"
      ? value
      : value && typeof value === "object"
        ? ((value as Json).path ?? (value as Json).link ?? (value as Json).route ?? (value as Json).url ?? (value as Json).pathname)
        : null;
  if (typeof candidate !== "string") return null;
  return candidate.trim().toLowerCase() || null;
}

function extractApplicationId(item: Json): number | null {
  const raw = item?.id_application ?? item?.applicationId ?? item?.idApplication ?? item?.app_id ?? item?.application_id;
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * Obtém os links de permissão do usuário no barramento. Usa os grupos do `user` validado
 * (/auth/validar); o JWT decodificado só serve de fallback se o `user` não trouxer grupos.
 * Erro de rede/5xx lança BarramentoUnavailableError (não cacheado).
 */
async function loadPermissions(token: string, user: Json, userAgent?: string): Promise<Permissions> {
  const base = getBarramentoBaseUrl();
  if (!base) throw new BarramentoUnavailableError("URL_AUTH_BARRAMENTO is not defined");
  if (!isValidToken(token)) return { links: [], reason: "token em formato inválido" };

  const fromUser = extractGroupIds(user);
  const source = fromUser.length > 0 ? fromUser : extractGroupIds(decodeJwtPayload(token));
  const groups = Array.from(new Set(source)).slice(0, MAX_GROUPS);
  if (groups.length === 0) return { links: [], reason: "usuário sem grupos" };

  const results = await Promise.all(
    groups.map(async (gid): Promise<{ items: Json[]; reason?: string }> => {
      let response: Response;
      try {
        // O barramento amarra o token ao User-Agent do navegador (bloqueia "node" como origem desconhecida),
        // então repassamos o mesmo UA que o authMiddleware já envia ao /auth/validar.
        response = await fetchBarramento(
          `${base}/permissionsLinksGroups/byGroup/${gid}`,
          token,
          userAgent ? { headers: { "User-Agent": userAgent } } : {}
        );
      } catch (e) {
        throw new BarramentoUnavailableError(e instanceof Error ? e.message : String(e));
      }
      if (response.status >= 500) throw new BarramentoUnavailableError(`barramento respondeu ${response.status}`);
      if (!response.ok) return { items: [], reason: `barramento respondeu ${response.status} para o grupo ${gid}` };

      let payload: Json;
      try {
        payload = await response.json();
      } catch {
        return { items: [], reason: `resposta inválida do barramento para o grupo ${gid}` };
      }
      return { items: Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : [] };
    })
  );

  const reasons = results.map((r) => r.reason).filter((r): r is string => !!r);
  return { links: results.flatMap((r) => r.items), reason: reasons[reasons.length - 1] };
}

async function getPermissions(token: string, user: Json, userAgent?: string): Promise<Permissions> {
  const userId = getUserIdFromUser(user);
  const key = userId !== null ? String(userId) : `token:${token}`;
  const cached = cacheGet(key);
  if (cached) return cached;
  const result = await loadPermissions(token, user, userAgent);
  cacheSet(key, result);
  return result;
}

/**
 * Decide se o usuário é administrador da aplicação: algum grupo seu tem, no barramento,
 * o link `/admin` (ou `/administrador`) da aplicação APP_ID.
 * Fail-closed: qualquer dúvida => `admin: false` com o motivo.
 */
export async function isAdminUser(token: string, user: Json, userAgent?: string): Promise<AdminCheck> {
  return hasAnyRoute(ADMIN_ROUTES, token, user, userAgent);
}

/** Algum grupo do usuário tem, na aplicação APP_ID, um dos links de `routes` (cache e fail-closed compartilhados). */
export async function hasAnyRoute(routes: readonly string[], token: string, user: Json, userAgent?: string): Promise<AdminCheck> {
  const perms = await getPermissions(token, user, userAgent);
  const hit = perms.links.some((item) => {
    const route = normalizeRoute(item);
    return extractApplicationId(item) === APP_ID && route !== null && routes.includes(route);
  });
  return hit ? { admin: true } : { admin: false, reason: perms.reason ?? `nenhum grupo concede ${routes[0]}` };
}

/** O usuário tem ao menos um link da aplicação APP_ID em algum grupo? Fail-closed. */
export async function hasAppAccess(token: string, user: Json, userAgent?: string): Promise<AdminCheck> {
  const perms = await getPermissions(token, user, userAgent);
  const hit = perms.links.some((item) => extractApplicationId(item) === APP_ID);
  return hit ? { admin: true } : { admin: false, reason: perms.reason ?? "nenhum grupo concede acesso à aplicação" };
}

export type Check<R extends AdminCheck = AdminCheck> = (token: string, user: Json, userAgent?: string) => Promise<R>;

/**
 * Cria um middleware fail-closed a partir de um `check` (após o authMiddleware): sem token 401, barramento fora 503,
 * negado 403. `onAllow` recebe o resultado concedido (ex.: um módulo grava o próprio nível de acesso no contexto).
 */
export function guard<R extends AdminCheck>(
  label: string,
  check: Check<R>,
  deniedMessage: string,
  onAllow?: (c: Context, result: R) => void,
) {
  return async (c: Context, next: Next) => {
    const token = c.get("authToken") as string | undefined;
    if (!token) {
      return c.json({ error: "No token provided", message: "No token provided" }, 401);
    }
    const user = c.get("user") as Json;

    let result: R;
    try {
      result = await check(token, user, c.req.header("user-agent") || undefined);
    } catch (e) {
      console.error(`[${label}] barramento indisponível: ${e instanceof Error ? e.message : String(e)}`);
      const unavailable = "Serviço de autenticação indisponível.";
      return c.json({ error: unavailable, message: unavailable }, 503);
    }

    if (!result.admin) {
      console.warn(`[${label}] acesso negado user=${getUserIdFromUser(user) ?? "?"}: ${result.reason ?? deniedMessage}`);
      return c.json({ error: deniedMessage, message: deniedMessage }, 403);
    }
    onAllow?.(c, result);
    return next();
  };
}

/** Middleware: exige administrador. Deve vir após o authMiddleware. */
const requireAdmin = guard("requireAdmin", isAdminUser, "Acesso restrito a administradores");
export default requireAdmin;

/** Middleware: exige acesso à aplicação (link da APP_ID em algum grupo). Após o authMiddleware. */
export const requireAppAccess = guard("requireAppAccess", hasAppAccess, "Sem acesso a esta aplicação");

/**
 * Cria um middleware fail-closed: métodos de leitura (GET/HEAD) cujo path case com a allowlist
 * exigem apenas acesso à aplicação; QUALQUER outra requisição exige administrador.
 */
export function requireAdminUnlessPublicRead(allowedReads: readonly RegExp[]) {
  return async (c: Context, next: Next) => {
    const isRead = c.req.method === "GET" || c.req.method === "HEAD";
    if (isRead && allowedReads.some((re) => re.test(c.req.path))) {
      return requireAppAccess(c, next);
    }
    return requireAdmin(c, next);
  };
}
