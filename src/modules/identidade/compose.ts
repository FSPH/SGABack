/**
 * Composição da identidade (Factory): liga as portas às implementações recebidas e devolve serviços, provider local e routers.
 * index.ts injeta a infraestrutura real (Prisma/argon2/jose); os testes injetam fakes. Sem efeito colateral na importação.
 */
import { notifyEmpresaCreated } from "../../platform/billing/empresaLifecycle.ts";
import { createRateLimiter, type RateLimiter } from "../../platform/http/rateLimit.ts";
import { AtorResolver } from "./application/AtorResolver.ts";
import { AuditoriaService } from "./application/AuditoriaService.ts";
import { EmpresaAdminService } from "./application/EmpresaAdminService.ts";
import { LoginService } from "./application/LoginService.ts";
import { LogoutService } from "./application/LogoutService.ts";
import { MeService } from "./application/MeService.ts";
import { PermissaoCatalogService } from "./application/PermissaoCatalogService.ts";
import { PermissaoEfetivaService } from "./application/PermissaoEfetivaService.ts";
import { RefreshService } from "./application/RefreshService.ts";
import { RoleAdminService } from "./application/RoleAdminService.ts";
import { SessionService } from "./application/SessionService.ts";
import { TrocarSenhaService } from "./application/TrocarSenhaService.ts";
import { UsuarioAdminService } from "./application/UsuarioAdminService.ts";
import type { AuthPolicy } from "./application/config.ts";
import type { Clock, PasswordHasher, PermissionCatalogPort, TokenService, UnitOfWork } from "./application/ports.ts";
import type { IdentidadeServices } from "./application/services.ts";
import { AuthCaches } from "./infra/AuthCaches.ts";
import { LocalAuthProvider } from "./infra/LocalAuthProvider.ts";
import { createAdminAuditoriaRouter, createAdminPermissoesRouter, createAdminRolesRouter, createAdminUsuariosRouter } from "./http/routes/adminRoutes.ts";
import { createAuthRouter } from "./http/routes/authRoutes.ts";
import { createPlatformRouter } from "./http/routes/platformRoutes.ts";

export interface IdentidadeDeps {
  readonly uow: UnitOfWork;
  readonly hasher: PasswordHasher;
  readonly tokens: TokenService;
  readonly clock: Clock;
  readonly catalog: PermissionCatalogPort;
  readonly policy: AuthPolicy;
  readonly secureCookies: boolean;
  readonly hashIp: (ip: string | null) => string | null;
  readonly caches?: AuthCaches;
  readonly limiters?: { loginIp: RateLimiter; loginIpEmail: RateLimiter; loginEmail: RateLimiter; refreshIp: RateLimiter; trocarSenha: RateLimiter };
}

const WINDOW_MS = 15 * 60_000;

function defaultLimiters() {
  return {
    // por IP (varredura), por IP+alvo (força bruta de um IP contra uma conta: 10) e por alvo isolado (limiar MAIS ALTO: freia ataque
    // distribuído sem deixar 10 requisições de um terceiro esgotarem o login do usuário legítimo).
    loginIp: createRateLimiter({ windowMs: WINDOW_MS, max: 30 }),
    loginIpEmail: createRateLimiter({ windowMs: WINDOW_MS, max: 10 }),
    loginEmail: createRateLimiter({ windowMs: WINDOW_MS, max: 40 }),
    refreshIp: createRateLimiter({ windowMs: WINDOW_MS, max: 120 }),
    trocarSenha: createRateLimiter({ windowMs: WINDOW_MS, max: 10 }),
  };
}

export function buildIdentidade(deps: IdentidadeDeps) {
  const caches = deps.caches ?? new AuthCaches();
  const limiters = deps.limiters ?? defaultLimiters();
  const { uow, hasher, tokens, clock, catalog, policy } = deps;

  const permissoes = new PermissaoEfetivaService(uow, catalog);
  const me = new MeService(uow, permissoes);
  const sessions = new SessionService(tokens, clock, policy);

  const services: IdentidadeServices = {
    login: new LoginService(uow, hasher, sessions, me, caches, clock, policy),
    refresh: new RefreshService(uow, tokens, sessions, caches, clock, policy),
    logout: new LogoutService(uow, tokens, caches, clock),
    trocarSenha: new TrocarSenhaService(uow, hasher, sessions, me, caches, clock, policy),
    me,
    usuarios: new UsuarioAdminService(uow, hasher, catalog, caches, clock, permissoes),
    roles: new RoleAdminService(uow, catalog, caches),
    empresas: new EmpresaAdminService(uow, hasher, catalog, caches, clock, notifyEmpresaCreated),
    catalogo: new PermissaoCatalogService(uow, catalog),
    auditoria: new AuditoriaService(uow),
    atores: new AtorResolver(uow),
  };

  const common = { services, hashIp: deps.hashIp, secureCookies: deps.secureCookies };
  return {
    services,
    caches,
    provider: new LocalAuthProvider(tokens, uow, permissoes, caches, clock),
    routers: {
      auth: createAuthRouter({ ...common, limiters }),
      platform: createPlatformRouter({ ...common, limiters }),
      adminUsuarios: createAdminUsuariosRouter(services),
      adminRoles: createAdminRolesRouter(services),
      adminPermissoes: createAdminPermissoesRouter(services),
      adminAuditoria: createAdminAuditoriaRouter(services),
    },
  };
}
