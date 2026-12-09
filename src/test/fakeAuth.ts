/**
 * Substituto de teste do authMiddleware para suítes de rota da Chamada (as rotas agora usam requirePermission, que lê c.get("auth")).
 * - `x-user` (JSON): grava `user` e `auth.userId` (compatível com as suítes antigas);
 * - `x-perms` (lista separada por vírgula): permissões do chamador; ausente => TODAS as do catálogo da Chamada ("admin completo").
 *   `x-perms: ""` => nenhuma permissão (usuário sem acesso).
 * - `x-token`: grava `authToken`.
 * Uso: vi.mock(".../authMiddleware.ts", async () => ({ default: (await import("<rel>/test/fakeAuth.ts")).fakeAuthMiddleware }))
 */
import type { Context, Next } from "hono";
import { CHAMADA_PERMISSION } from "../modules/chamada/domain/permissions.ts";
import type { AuthContext } from "../platform/auth/authPort.ts";

export const ALL_CHAMADA_PERMISSIONS: readonly string[] = Object.values(CHAMADA_PERMISSION);

export function fakeAuthContext(userId: number | null, perms: readonly string[]): AuthContext {
  return {
    userId,
    empresaId: 1,
    permissions: new Set(perms),
    isSuperAdmin: false,
    displayName: "Teste",
    source: "barramento",
  };
}

export async function fakeAuthMiddleware(c: Context, next: Next) {
  const raw = c.req.header("x-user");
  const user = raw ? JSON.parse(raw) : undefined;
  if (user) c.set("user", user);
  const token = c.req.header("x-token");
  if (token) c.set("authToken", token);
  const permsHeader = c.req.header("x-perms");
  const perms = permsHeader === undefined ? ALL_CHAMADA_PERMISSIONS : permsHeader.split(",").map((s) => s.trim()).filter(Boolean);
  c.set("auth", fakeAuthContext(typeof user?.id === "number" ? user.id : null, perms));
  await next();
}

/**
 * Para suítes que simulam o BARRAMENTO via fetch (links de menu do papel): grava `auth` com as permissões resolvidas sob demanda
 * exatamente como o provider (loadAppLinks + mapLinksToPermissions sobre o catálogo registrado), sem exigir token real.
 * Usuário: header `x-user` (JSON) ou `{ id: 1 }`.
 */
import "./registerChamadaPermissions.ts";
import { listPermissions } from "../platform/auth/permissionRegistry.ts";
import { loadAppLinks } from "../platform/auth/providers/barramentoPermissions.ts";
import { mapLinksToPermissions } from "../platform/auth/providers/barramentoProvider.ts";

const FAKE_TOKEN = `h.${Buffer.from(JSON.stringify({ groups_ids: [3] })).toString("base64url")}.s`;

export async function barramentoLinksAuthMiddleware(c: Context, next: Next) {
  const raw = c.req.header("x-user");
  const user = raw ? JSON.parse(raw) : { id: 1 };
  c.set("user", user);
  c.set("authToken", FAKE_TOKEN);
  c.set("auth", {
    userId: typeof user.id === "number" ? user.id : null,
    empresaId: 1,
    permissions: new Set<string>(),
    isSuperAdmin: false,
    displayName: "Teste",
    source: "barramento",
    loadPermissions: async () => mapLinksToPermissions(await loadAppLinks(FAKE_TOKEN, user), listPermissions()),
  } satisfies AuthContext);
  await next();
}
