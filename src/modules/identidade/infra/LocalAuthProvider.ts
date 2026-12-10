/**
 * AuthProvider do modo `local` (AUTH_MODE=local): autentica pelo cookie httpOnly `sga_at` (JWT HS256 sem permissões). A cada requisição
 * valida o token, confere no servidor (cache curto) que usuário/empresa/sessão seguem ativos e que `ver` bate com o permissions_version
 * atual, e expõe as permissões efetivas SOB DEMANDA (loadPermissions, cache por empresaId:userId:permissionsVersion:entitlementsVersion),
 * (PermissaoEfetivaService já as INTERSECTA com o que a empresa contratou; sem Cobrança ligada nada é cortado).
 * Troca de senha pendente (must_change_password) só deixa passar /api/auth/*.
 */
import { parse } from "hono/utils/cookie";
import type { AuthContext, AuthProvider, AuthRequest, AuthResult } from "../../../platform/auth/authPort.ts";
import { ALL_ENTITLEMENTS, getEntitlements } from "../../../platform/billing/entitlements.ts";
import type { PermissaoEfetivaService } from "../application/PermissaoEfetivaService.ts";
import type { AccessClaims, Clock, TokenService, UnitOfWork } from "../application/ports.ts";
import { ACCESS_COOKIE } from "../domain/sessionCookies.ts";
import type { AuthCaches, SessionState } from "./AuthCaches.ts";

const AUTH_PATH_PREFIX = "/api/auth/";

export class LocalAuthProvider implements AuthProvider {
  readonly mode = "local" as const;

  constructor(
    private readonly tokens: TokenService,
    private readonly uow: UnitOfWork,
    private readonly permissoes: PermissaoEfetivaService,
    private readonly caches: AuthCaches,
    private readonly clock: Clock,
  ) {}

  hasCredentials(req: AuthRequest): boolean {
    return !!parse(req.header("cookie") ?? "")[ACCESS_COOKIE];
  }

  private async carregarEstado(claims: AccessClaims): Promise<SessionState> {
    const key = `${claims.sub}:${claims.sid}`;
    const hit = this.caches.state.get(key);
    if (hit) return hit;
    const { usuarios, empresas, sessoes } = this.uow.repos;
    const usuario = await usuarios.findById(claims.emp, claims.sub);
    const empresa = claims.emp === null ? null : await empresas.findById(claims.emp);
    const state: SessionState = {
      usuario,
      empresaAtiva: claims.emp === null || empresa?.isActive === true,
      sessaoAtiva: await sessoes.isFamilyActive(claims.sid, this.clock.now()),
    };
    this.caches.state.set(key, claims.sub, state);
    return state;
  }

  async authenticate(req: AuthRequest): Promise<AuthResult> {
    const raw = parse(req.header("cookie") ?? "")[ACCESS_COOKIE];
    if (!raw) return { kind: "unauthenticated", message: "No token provided" };

    const claims = await this.tokens.verifyAccess(raw);
    if (!claims) return { kind: "unauthenticated", message: "Token inválido" };

    const { usuario, empresaAtiva, sessaoAtiva } = await this.carregarEstado(claims);
    if (!usuario || !usuario.isActive || !empresaAtiva || !sessaoAtiva || usuario.permissionsVersion !== claims.ver) {
      return { kind: "unauthenticated", message: "Sessão expirada" };
    }

    if (usuario.mustChangePassword && !new URL(req.url).pathname.startsWith(AUTH_PATH_PREFIX)) {
      return { kind: "unauthenticated", status: 403, message: "Troca de senha obrigatória" };
    }

    let memo: Promise<ReadonlySet<string>> | undefined;
    const resolve = async (): Promise<ReadonlySet<string>> => {
      // Super-admin (escopo de plataforma) não tem contrato. A versão dos entitlements entra na chave: mudou o contrato, o cache deixa de valer.
      const entitlements = usuario.isSuperAdmin || usuario.empresaId === null ? ALL_ENTITLEMENTS : await getEntitlements(usuario.empresaId);
      const permKey = `${claims.emp ?? 0}:${usuario.id}:${usuario.permissionsVersion}:${entitlements.version}`;
      const cached = this.caches.permissions.get(permKey);
      if (cached) return cached;
      const efetivas = await this.permissoes.calcular(usuario);
      this.caches.permissions.set(permKey, usuario.id, efetivas);
      return efetivas;
    };

    const context: AuthContext = {
      userId: usuario.id,
      empresaId: usuario.empresaId,
      permissions: new Set(),
      isSuperAdmin: usuario.isSuperAdmin,
      displayName: usuario.nome,
      source: "local",
      loadPermissions: () => (memo ??= resolve()),
    };
    return {
      kind: "ok",
      context,
      // compatibilidade com código legado que lê c.get("user") (id/nome do operador)
      contextVars: { user: { id: usuario.id, user: usuario.email, username: usuario.email, name: usuario.nome } },
    };
  }
}
