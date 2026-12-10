/**
 * Portas (DIP) da aplicação de identidade: os casos de uso dependem destas interfaces; Prisma/argon2/jose/relógio ficam em infra/.
 * Toda consulta de repositório recebe o empresaId EXPLÍCITO (nunca contexto implícito): o isolamento não depende do AsyncLocalStorage.
 */
import type { Usuario } from "../domain/usuario.ts";
import type { AuthAuditEvent } from "../domain/auditEvents.ts";

// ── Serviços técnicos ───────────────────────────────────────────────────────

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(hash: string, password: string): Promise<boolean>;
}

/** Claims do access token (SEM permissões: elas são resolvidas no servidor). `emp` é null para o super-admin. */
export interface AccessClaims {
  readonly sub: number;
  readonly emp: number | null;
  readonly sid: string;
  readonly ver: number;
}

export interface TokenService {
  signAccess(claims: AccessClaims): Promise<{ token: string; expiresAt: Date }>;
  /** null se assinatura/alg/iss/aud/exp/formato não baterem. */
  verifyAccess(token: string): Promise<AccessClaims | null>;
  /** Refresh opaco (32 bytes aleatórios); só o hash SHA-256 é persistido. */
  newRefreshToken(): { token: string; hash: string };
  hashRefreshToken(token: string): string;
  newFamilyId(): string;
}

export interface Clock {
  now(): Date;
}

/** Invalida o que o provider local mantém em cache (estado do usuário/permissões) após mudanças de acesso. */
export interface AuthCacheInvalidator {
  invalidateUser(userId: number): void;
  invalidateAll(): void;
}

export interface CatalogItem {
  readonly key: string;
  readonly descricao: string;
  readonly module: string;
  readonly platformOnly?: boolean;
  readonly ceilingExempt?: boolean;
}

export interface PermissionCatalogPort {
  list(): readonly CatalogItem[];
}

// ── Registros ───────────────────────────────────────────────────────────────

export interface EmpresaRecord {
  readonly id: number;
  readonly nome: string;
  readonly slug: string;
  readonly cnpj: string | null;
  readonly isActive: boolean;
  readonly permissoesTeto: readonly string[];
  readonly createdAt: Date;
}

export interface RoleRecord {
  readonly id: number;
  readonly empresaId: number;
  readonly nome: string;
  readonly descricao: string | null;
  readonly permissoes: readonly string[];
  readonly usuarios: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface RefreshTokenRecord {
  readonly id: number;
  readonly userId: number;
  readonly familyId: string;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
  /** Elo que sucedeu este token na rotação (null = nunca rotacionado, ex.: revogado por logout). */
  readonly replacedById: number | null;
}

export interface AuditEntry {
  readonly empresaId: number | null;
  readonly event: AuthAuditEvent;
  readonly actorUserId?: number | null;
  readonly targetUserId?: number | null;
  readonly ipHash?: string | null;
  readonly details?: Record<string, unknown> | null;
}

export interface AuditRecord extends AuditEntry {
  readonly id: string;
  readonly at: Date;
}

// ── Repositórios ────────────────────────────────────────────────────────────

export interface NovoUsuario {
  readonly empresaId: number | null;
  readonly nome: string;
  readonly email: string;
  readonly passwordHash: string;
  readonly isSuperAdmin?: boolean;
  readonly isEmpresaAdmin: boolean;
  readonly mustChangePassword: boolean;
}

export interface UsuarioPatch {
  readonly nome?: string;
  readonly email?: string;
  readonly isActive?: boolean;
  readonly isEmpresaAdmin?: boolean;
  readonly passwordHash?: string;
  readonly mustChangePassword?: boolean;
  readonly failedAttempts?: number;
  readonly lockedUntil?: Date | null;
  /** Incrementa permissions_version (invalida os access tokens em circulação). */
  readonly bumpVersion?: boolean;
}

export interface UsuarioListQuery {
  readonly busca?: string;
  readonly page: number;
  readonly pageSize: number;
}

export interface UsuarioRepository {
  /** Login unificado: o e-mail é ÚNICO NA PLATAFORMA (índice users_email_lower_key), então a busca é global (qualquer empresa ou super-admin). */
  findByEmailGlobal(email: string): Promise<Usuario | null>;
  findSuperAdminByEmail(email: string): Promise<Usuario | null>;
  /** Usuário da empresa (null = super-admin). Outra empresa => null. */
  findById(empresaId: number | null, id: number): Promise<Usuario | null>;
  /** Sem filtro de empresa: só para resolver o dono de um refresh token. */
  findByIdAny(id: number): Promise<Usuario | null>;
  listByEmpresa(empresaId: number, query: UsuarioListQuery): Promise<{ items: Usuario[]; total: number }>;
  /** Lança conflict EMAIL_IN_USE quando o e-mail já existe em QUALQUER empresa (unicidade global). */
  create(novo: NovoUsuario): Promise<Usuario>;
  update(empresaId: number | null, id: number, patch: UsuarioPatch): Promise<Usuario | null>;
  replaceRoles(empresaId: number, userId: number, roleIds: readonly number[], assignedBy: number | null): Promise<void>;
  replaceOverrides(empresaId: number, userId: number, grants: readonly string[], denies: readonly string[], createdBy: number | null): Promise<void>;
  bumpVersionByRole(empresaId: number, roleId: number): Promise<void>;
  bumpVersionByEmpresa(empresaId: number): Promise<void>;
  /** Trava (FOR UPDATE) e devolve os ids dos administradores ATIVOS da empresa: serializa as mudanças que podem zerá-los. */
  lockActiveAdmins(empresaId: number): Promise<number[]>;
  /** Trava a linha do usuário (login/lockout serializados). */
  lockById(id: number): Promise<Usuario | null>;
  saveLoginState(usuario: Usuario): Promise<void>;
}

export interface NovoRole {
  readonly nome: string;
  readonly descricao: string | null;
  readonly permissoes: readonly string[];
}

export interface RoleRepository {
  list(empresaId: number): Promise<RoleRecord[]>;
  findById(empresaId: number, id: number): Promise<RoleRecord | null>;
  /** `lock: "share"` trava as linhas (FOR SHARE) até o fim da transação: impede a exclusão concorrente de papel que está sendo atribuído. */
  findByIds(empresaId: number, ids: readonly number[], opts?: { lock?: "share" }): Promise<RoleRecord[]>;
  /** Trava o papel (FOR UPDATE) na transação e o devolve; outra empresa/inexistente => null. */
  lockById(empresaId: number, id: number): Promise<RoleRecord | null>;
  /** Lança conflict ROLE_NAME_IN_USE se o nome já existe na empresa. */
  create(empresaId: number, novo: NovoRole): Promise<RoleRecord>;
  update(empresaId: number, id: number, patch: Partial<NovoRole>): Promise<RoleRecord | null>;
  delete(empresaId: number, id: number): Promise<boolean>;
  countUsers(empresaId: number, roleId: number): Promise<number>;
}

export interface EmpresaRepository {
  findById(id: number): Promise<EmpresaRecord | null>;
  findBySlug(slug: string): Promise<EmpresaRecord | null>;
  list(): Promise<EmpresaRecord[]>;
  /** Lança conflict SLUG_IN_USE / CNPJ_IN_USE. */
  create(novo: { nome: string; slug: string; cnpj: string | null; permissoesTeto: readonly string[] }): Promise<EmpresaRecord>;
  update(id: number, patch: { nome?: string; cnpj?: string | null; isActive?: boolean; permissoesTeto?: readonly string[] }): Promise<EmpresaRecord | null>;
}

export interface SessionRepository {
  create(data: { userId: number; tokenHash: string; familyId: string; expiresAt: Date; ipHash: string | null; userAgent: string | null }): Promise<RefreshTokenRecord>;
  findByHash(tokenHash: string): Promise<RefreshTokenRecord | null>;
  findById(id: number): Promise<RefreshTokenRecord | null>;
  /** Revoga o token só se ainda ativo (atômico). false = já usado/revogado (reuso). */
  claim(id: number, now: Date): Promise<boolean>;
  linkReplacement(id: number, replacedById: number): Promise<void>;
  revokeFamily(familyId: string, now: Date): Promise<void>;
  revokeAllForUser(userId: number, now: Date): Promise<void>;
  revokeAllForEmpresa(empresaId: number, now: Date): Promise<void>;
  isFamilyActive(familyId: string, now: Date): Promise<boolean>;
}

export interface AuditRepository {
  record(entry: AuditEntry): Promise<void>;
  /** empresaId null = trilha da PLATAFORMA (eventos do super-admin, sem empresa). */
  list(empresaId: number | null, query: { page: number; pageSize: number; event?: string }): Promise<{ items: AuditRecord[]; total: number }>;
}

export interface PermissionTableRepository {
  /** Upsert do catálogo registrado (tabela `permissions`, alvo das FKs de role_permissions). */
  sync(items: readonly CatalogItem[]): Promise<void>;
}

export interface Repos {
  readonly usuarios: UsuarioRepository;
  readonly roles: RoleRepository;
  readonly empresas: EmpresaRepository;
  readonly sessoes: SessionRepository;
  readonly auditoria: AuditRepository;
  readonly permissoes: PermissionTableRepository;
}

/** Unidade de trabalho: `repos` fora de transação; `run` agrupa várias operações atomicamente. */
export interface UnitOfWork {
  readonly repos: Repos;
  run<T>(fn: (repos: Repos) => Promise<T>): Promise<T>;
}
