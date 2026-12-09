/**
 * Doubles de teste da identidade: repositórios em memória (mesmas regras de unicidade/escopo por empresa do Prisma), UnitOfWork com
 * exclusão mútua (simula a serialização transacional), hasher rápido, relógio controlável e uma "fábrica" que monta o módulo inteiro
 * (compose.ts) com a JoseTokenService REAL. Só testes importam este arquivo.
 */
import { buildIdentidade } from "../modules/identidade/compose.ts";
import type {
  AuditEntry, AuditRecord, CatalogItem, Clock, EmpresaRecord, EmpresaRepository, NovoRole, NovoUsuario, PasswordHasher, PermissionCatalogPort,
  PermissionTableRepository, RefreshTokenRecord, Repos, RoleRecord, RoleRepository, SessionRepository, UnitOfWork, UsuarioListQuery,
  UsuarioPatch, UsuarioRepository, AuditRepository,
} from "../modules/identidade/application/ports.ts";
import type { AuthPolicy } from "../modules/identidade/application/config.ts";
import { identidadeError } from "../modules/identidade/domain/errors.ts";
import { DEFAULT_LOCKOUT, Usuario } from "../modules/identidade/domain/usuario.ts";
import { JoseTokenService } from "../modules/identidade/infra/JoseTokenService.ts";
import { clearAuthProviders, registerAuthProvider } from "../platform/auth/authPort.ts";
import { createRateLimiter } from "../platform/http/rateLimit.ts";

export const DEFAULT_AUTH_POLICY: AuthPolicy = { lockout: DEFAULT_LOCKOUT, refreshTtlMs: 7 * 24 * 3_600_000, refreshGraceMs: 10_000 };
export const TEST_JWT_SECRET = "0123456789abcdef0123456789abcdef-test-secret";

export const TEST_CATALOG: readonly CatalogItem[] = [
  { key: "app.acessar", descricao: "Acessar", module: "chamada" },
  { key: "analytics.ler", descricao: "Ver indicadores", module: "chamada" },
  { key: "cadastros.salas.ler", descricao: "Ver salas", module: "chamada" },
  { key: "cadastros.salas.escrever", descricao: "Editar salas", module: "chamada" },
  { key: "cadastros.unidades.ler", descricao: "Ver unidades", module: "chamada" },
  { key: "cadastros.unidades.escrever", descricao: "Editar unidades", module: "chamada" },
  { key: "captacao.atendimento", descricao: "Atendimento", module: "captacao" },
  { key: "captacao.agendas.gerir", descricao: "Gerir agendas", module: "captacao" },
  { key: "captacao.doadores.gerir", descricao: "Gerir doadores", module: "captacao" },
  { key: "usuarios.ler", descricao: "Ver usuários", module: "identidade" },
  { key: "usuarios.gerir", descricao: "Gerir usuários", module: "identidade" },
  { key: "papeis.ler", descricao: "Ver papéis", module: "identidade" },
  { key: "papeis.gerir", descricao: "Gerir papéis", module: "identidade" },
  { key: "auditoria.ler", descricao: "Auditoria", module: "identidade" },
  { key: "plataforma.empresas.gerir", descricao: "Plataforma", module: "identidade", platformOnly: true },
];

export class FakeClock implements Clock {
  constructor(public current = new Date("2026-12-09T12:00:00.000Z")) {}
  now(): Date {
    return new Date(this.current);
  }
  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}

/** Hash "rápido" e determinístico (o argon2 real tem o próprio teste). */
export class FakeHasher implements PasswordHasher {
  hashCalls = 0;
  verifyCalls = 0;
  async hash(p: string) {
    this.hashCalls++;
    return `fake$${p}`;
  }
  async verify(hash: string, p: string) {
    this.verifyCalls++;
    return hash === `fake$${p}`;
  }
}

interface UserRow {
  id: number; empresaId: number | null; nome: string; email: string; passwordHash: string; isActive: boolean; isSuperAdmin: boolean;
  isEmpresaAdmin: boolean; mustChangePassword: boolean; lastLoginAt: Date | null; failedAttempts: number; lockedUntil: Date | null;
  permissionsVersion: number;
}
interface RoleRow { id: number; empresaId: number; nome: string; descricao: string | null; permissoes: string[]; createdAt: Date; updatedAt: Date }
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
interface TokenRow extends Mutable<RefreshTokenRecord> { tokenHash: string; replacedById: number | null }

export class MemoryStore {
  users = new Map<number, UserRow>();
  roles = new Map<number, RoleRow>();
  userRoles: Array<{ userId: number; roleId: number; empresaId: number }> = [];
  overrides: Array<{ userId: number; key: string; effect: "grant" | "deny" }> = [];
  empresas = new Map<number, EmpresaRecord>();
  tokens = new Map<number, TokenRow>();
  audits: AuditRecord[] = [];
  syncedPermissions: CatalogItem[] = [];
  private seq = { user: 0, role: 0, empresa: 0, token: 0, audit: 0 };
  constructor(private readonly clock: Clock = new FakeClock()) {}

  nextId(kind: keyof MemoryStore["seq"]): number {
    return ++this.seq[kind];
  }

  toUsuario(r: UserRow): Usuario {
    return new Usuario({
      ...r,
      roleIds: this.userRoles.filter((x) => x.userId === r.id).map((x) => x.roleId),
      grants: this.overrides.filter((o) => o.userId === r.id && o.effect === "grant").map((o) => o.key),
      denies: this.overrides.filter((o) => o.userId === r.id && o.effect === "deny").map((o) => o.key),
    });
  }

  toRole(r: RoleRow): RoleRecord {
    return { ...r, usuarios: this.userRoles.filter((x) => x.roleId === r.id).length };
  }

  audit(e: AuditEntry): void {
    this.audits.push({ ...e, id: String(this.nextId("audit")), at: this.clock.now() });
  }

  auditEvents(event?: string): AuditRecord[] {
    return event ? this.audits.filter((a) => a.event === event) : this.audits;
  }
}

class UsuariosFake implements UsuarioRepository {
  constructor(private readonly s: MemoryStore) {}
  private find(pred: (u: UserRow) => boolean) {
    const row = [...this.s.users.values()].find(pred);
    return row ? this.s.toUsuario(row) : null;
  }
  async findByEmail(empresaId: number, email: string) { return this.find((u) => u.empresaId === empresaId && u.email === email && !u.isSuperAdmin); }
  async findSuperAdminByEmail(email: string) { return this.find((u) => u.empresaId === null && u.isSuperAdmin && u.email === email); }
  async findById(empresaId: number | null, id: number) { return this.find((u) => u.id === id && u.empresaId === empresaId); }
  async findByIdAny(id: number) { return this.find((u) => u.id === id); }
  async listByEmpresa(empresaId: number, q: UsuarioListQuery) {
    const all = [...this.s.users.values()]
      .filter((u) => u.empresaId === empresaId && (!q.busca || u.nome.toLowerCase().includes(q.busca.toLowerCase()) || u.email.includes(q.busca.toLowerCase())))
      .sort((a, b) => a.nome.localeCompare(b.nome) || a.id - b.id);
    return { total: all.length, items: all.slice((q.page - 1) * q.pageSize, q.page * q.pageSize).map((u) => this.s.toUsuario(u)) };
  }
  async create(n: NovoUsuario) {
    const dup = [...this.s.users.values()].some((u) => u.empresaId === n.empresaId && u.email === n.email);
    if (dup) throw identidadeError.conflict("EMAIL_IN_USE", "Já existe um usuário com este e-mail nesta empresa");
    const row: UserRow = {
      id: this.s.nextId("user"), empresaId: n.empresaId, nome: n.nome, email: n.email, passwordHash: n.passwordHash, isActive: true,
      isSuperAdmin: n.isSuperAdmin ?? false, isEmpresaAdmin: n.isEmpresaAdmin, mustChangePassword: n.mustChangePassword, lastLoginAt: null,
      failedAttempts: 0, lockedUntil: null, permissionsVersion: 0,
    };
    this.s.users.set(row.id, row);
    return this.s.toUsuario(row);
  }
  async update(empresaId: number | null, id: number, patch: UsuarioPatch) {
    const row = this.s.users.get(id);
    if (!row || row.empresaId !== empresaId) return null;
    const { bumpVersion, ...fields } = patch;
    if (fields.email !== undefined && [...this.s.users.values()].some((u) => u.id !== id && u.empresaId === empresaId && u.email === fields.email)) {
      throw identidadeError.conflict("EMAIL_IN_USE", "Já existe um usuário com este e-mail nesta empresa");
    }
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) (row as any)[k] = v;
    if (bumpVersion) row.permissionsVersion++;
    return this.s.toUsuario(row);
  }
  async replaceRoles(empresaId: number, userId: number, roleIds: readonly number[]) {
    const u = this.s.users.get(userId);
    if (!u || u.empresaId !== empresaId) throw identidadeError.notFound();
    for (const id of roleIds) if (this.s.roles.get(id)?.empresaId !== empresaId) throw new Error("FK composta: papel de outra empresa");
    this.s.userRoles = this.s.userRoles.filter((x) => x.userId !== userId);
    for (const roleId of roleIds) this.s.userRoles.push({ userId, roleId, empresaId });
  }
  async replaceOverrides(empresaId: number, userId: number, grants: readonly string[], denies: readonly string[]) {
    if (this.s.users.get(userId)?.empresaId !== empresaId) throw identidadeError.notFound("Usuário não encontrado");
    this.s.overrides = this.s.overrides.filter((o) => o.userId !== userId);
    for (const key of grants) this.s.overrides.push({ userId, key, effect: "grant" });
    for (const key of denies) this.s.overrides.push({ userId, key, effect: "deny" });
  }
  async bumpVersionByRole(empresaId: number, roleId: number) {
    for (const x of this.s.userRoles) if (x.roleId === roleId && x.empresaId === empresaId) this.s.users.get(x.userId)!.permissionsVersion++;
  }
  async bumpVersionByEmpresa(empresaId: number) {
    for (const u of this.s.users.values()) if (u.empresaId === empresaId) u.permissionsVersion++;
  }
  async lockActiveAdmins(empresaId: number) {
    return [...this.s.users.values()].filter((u) => u.empresaId === empresaId && u.isEmpresaAdmin && u.isActive).map((u) => u.id);
  }
  async lockById(id: number) { return this.findByIdAny(id); }
  async saveLoginState(u: Usuario) {
    const row = this.s.users.get(u.id);
    if (row) Object.assign(row, { failedAttempts: u.failedAttempts, lockedUntil: u.lockedUntil, lastLoginAt: u.lastLoginAt });
  }
}

class RolesFake implements RoleRepository {
  constructor(private readonly s: MemoryStore) {}
  async list(empresaId: number) { return [...this.s.roles.values()].filter((r) => r.empresaId === empresaId).sort((a, b) => a.nome.localeCompare(b.nome)).map((r) => this.s.toRole(r)); }
  async findById(empresaId: number, id: number) { const r = this.s.roles.get(id); return r && r.empresaId === empresaId ? this.s.toRole(r) : null; }
  async findByIds(empresaId: number, ids: readonly number[]) { return [...this.s.roles.values()].filter((r) => r.empresaId === empresaId && ids.includes(r.id)).map((r) => this.s.toRole(r)); }
  async lockById(empresaId: number, id: number) { return this.findById(empresaId, id); }
  async create(empresaId: number, n: NovoRole) {
    if ([...this.s.roles.values()].some((r) => r.empresaId === empresaId && r.nome === n.nome)) throw identidadeError.conflict("ROLE_NAME_IN_USE", "nome em uso");
    const now = new Date();
    const row: RoleRow = { id: this.s.nextId("role"), empresaId, nome: n.nome, descricao: n.descricao, permissoes: [...n.permissoes], createdAt: now, updatedAt: now };
    this.s.roles.set(row.id, row);
    return this.s.toRole(row);
  }
  async update(empresaId: number, id: number, patch: Partial<NovoRole>) {
    const r = this.s.roles.get(id);
    if (!r || r.empresaId !== empresaId) return null;
    if (patch.nome !== undefined && [...this.s.roles.values()].some((x) => x.id !== id && x.empresaId === empresaId && x.nome === patch.nome)) {
      throw identidadeError.conflict("ROLE_NAME_IN_USE", "nome em uso");
    }
    if (patch.nome !== undefined) r.nome = patch.nome;
    if (patch.descricao !== undefined) r.descricao = patch.descricao;
    if (patch.permissoes) r.permissoes = [...patch.permissoes];
    return this.s.toRole(r);
  }
  async delete(empresaId: number, id: number) {
    const r = this.s.roles.get(id);
    if (!r || r.empresaId !== empresaId) return false;
    this.s.roles.delete(id);
    return true;
  }
  async countUsers(empresaId: number, roleId: number) { return this.s.userRoles.filter((x) => x.roleId === roleId && x.empresaId === empresaId).length; }
}

class EmpresasFake implements EmpresaRepository {
  constructor(private readonly s: MemoryStore) {}
  async findById(id: number) { return this.s.empresas.get(id) ?? null; }
  async findBySlug(slug: string) { return [...this.s.empresas.values()].find((e) => e.slug === slug) ?? null; }
  async list() { return [...this.s.empresas.values()]; }
  async create(n: { nome: string; slug: string; cnpj: string | null; permissoesTeto: readonly string[] }) {
    if ([...this.s.empresas.values()].some((e) => e.slug === n.slug)) throw identidadeError.conflict("SLUG_IN_USE", "slug em uso");
    if (n.cnpj && [...this.s.empresas.values()].some((e) => e.cnpj === n.cnpj)) throw identidadeError.conflict("CNPJ_IN_USE", "cnpj em uso");
    const e: EmpresaRecord = { id: this.s.nextId("empresa"), nome: n.nome, slug: n.slug, cnpj: n.cnpj, isActive: true, permissoesTeto: [...n.permissoesTeto], createdAt: new Date() };
    this.s.empresas.set(e.id, e);
    return e;
  }
  async update(id: number, patch: { nome?: string; cnpj?: string | null; isActive?: boolean; permissoesTeto?: readonly string[] }) {
    const e = this.s.empresas.get(id);
    if (!e) return null;
    if (patch.cnpj && [...this.s.empresas.values()].some((o) => o.id !== id && o.cnpj === patch.cnpj)) throw identidadeError.conflict("CNPJ_IN_USE", "cnpj em uso");
    const next = { ...e, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) } as EmpresaRecord;
    this.s.empresas.set(id, next);
    return next;
  }
}

class SessoesFake implements SessionRepository {
  constructor(private readonly s: MemoryStore) {}
  async create(d: { userId: number; tokenHash: string; familyId: string; expiresAt: Date }) {
    const row: TokenRow = { id: this.s.nextId("token"), userId: d.userId, tokenHash: d.tokenHash, familyId: d.familyId, expiresAt: d.expiresAt, revokedAt: null, replacedById: null };
    this.s.tokens.set(row.id, row);
    return row;
  }
  async findByHash(hash: string) { return [...this.s.tokens.values()].find((t) => t.tokenHash === hash) ?? null; }
  async findById(id: number) { return this.s.tokens.get(id) ?? null; }
  async claim(id: number, now: Date) {
    const t = this.s.tokens.get(id);
    if (!t || t.revokedAt) return false;
    t.revokedAt = now;
    return true;
  }
  async linkReplacement(id: number, replacedById: number) { this.s.tokens.get(id)!.replacedById = replacedById; }
  async revokeFamily(familyId: string, now: Date) { for (const t of this.s.tokens.values()) if (t.familyId === familyId && !t.revokedAt) t.revokedAt = now; }
  async revokeAllForUser(userId: number, now: Date) { for (const t of this.s.tokens.values()) if (t.userId === userId && !t.revokedAt) t.revokedAt = now; }
  async revokeAllForEmpresa(empresaId: number, now: Date) {
    for (const t of this.s.tokens.values()) if (this.s.users.get(t.userId)?.empresaId === empresaId && !t.revokedAt) t.revokedAt = now;
  }
  async isFamilyActive(familyId: string, now: Date) {
    return [...this.s.tokens.values()].some((t) => t.familyId === familyId && !t.revokedAt && t.expiresAt > now);
  }
}

class AuditFake implements AuditRepository {
  constructor(private readonly s: MemoryStore) {}
  async record(e: AuditEntry) { this.s.audit(e); }
  async list(empresaId: number | null, q: { page: number; pageSize: number; event?: string }) {
    const all = this.s.audits.filter((a) => a.empresaId === empresaId && (!q.event || a.event === q.event)).reverse();
    return { total: all.length, items: all.slice((q.page - 1) * q.pageSize, q.page * q.pageSize) };
  }
}

class PermissoesFake implements PermissionTableRepository {
  constructor(private readonly s: MemoryStore) {}
  async sync(items: readonly CatalogItem[]) { this.s.syncedPermissions = [...items]; }
}

/** Mutex simples: `run` serializa as "transações" (equivale ao FOR UPDATE do Postgres). */
export class MemoryUnitOfWork implements UnitOfWork {
  readonly repos: Repos;
  private tail: Promise<unknown> = Promise.resolve();
  constructor(readonly store: MemoryStore) {
    this.repos = {
      usuarios: new UsuariosFake(store), roles: new RolesFake(store), empresas: new EmpresasFake(store),
      sessoes: new SessoesFake(store), auditoria: new AuditFake(store), permissoes: new PermissoesFake(store),
    };
  }
  run<T>(fn: (repos: Repos) => Promise<T>): Promise<T> {
    const result = this.tail.then(() => fn(this.repos));
    this.tail = result.catch(() => undefined);
    return result;
  }
}

export const testCatalog: PermissionCatalogPort = { list: () => TEST_CATALOG };

export interface Harness {
  readonly store: MemoryStore;
  readonly uow: MemoryUnitOfWork;
  readonly clock: FakeClock;
  readonly hasher: FakeHasher;
  readonly tokens: JoseTokenService;
  readonly identidade: ReturnType<typeof buildIdentidade>;
}

/** Módulo montado com fakes de persistência e jose real. `registerProvider` liga o provider local ao authMiddleware (modo local). */
export function createHarness(opts: { registerProvider?: boolean; policy?: typeof DEFAULT_AUTH_POLICY; secureCookies?: boolean; limits?: { loginIp?: number; loginIpEmail?: number; loginEmail?: number; trocarSenha?: number } } = {}): Harness {
  const clock = new FakeClock();
  const store = new MemoryStore(clock);
  const uow = new MemoryUnitOfWork(store);
  const hasher = new FakeHasher();
  const tokens = new JoseTokenService({ secret: () => TEST_JWT_SECRET, accessTtlSec: 15 * 60, clock });
  const identidade = buildIdentidade({
    uow, hasher, tokens, clock, catalog: testCatalog, policy: opts.policy ?? DEFAULT_AUTH_POLICY, secureCookies: opts.secureCookies ?? false, hashIp: (ip) => (ip ? `h(${ip})` : null),
    limiters: {
      loginIp: createRateLimiter({ windowMs: 60_000, max: opts.limits?.loginIp ?? 1000 }), loginEmail: createRateLimiter({ windowMs: 60_000, max: opts.limits?.loginEmail ?? 1000 }),
      loginIpEmail: createRateLimiter({ windowMs: 60_000, max: opts.limits?.loginIpEmail ?? 1000 }),
      refreshIp: createRateLimiter({ windowMs: 60_000, max: 1000 }), trocarSenha: createRateLimiter({ windowMs: 60_000, max: opts.limits?.trocarSenha ?? 1000 }),
    },
  });
  if (opts.registerProvider) {
    clearAuthProviders();
    registerAuthProvider(identidade.provider);
  }
  return { store, uow, clock, hasher, tokens, identidade };
}

// ── Semeadura de cenário ─────────────────────────────────────────────────────

export async function seedEmpresa(h: Harness, slug: string, teto: string[] = TEST_CATALOG.filter((c) => !c.platformOnly).map((c) => c.key)): Promise<EmpresaRecord> {
  return h.uow.repos.empresas.create({ nome: `Empresa ${slug}`, slug, cnpj: null, permissoesTeto: teto });
}

export async function seedUsuario(
  h: Harness,
  empresaId: number | null,
  email: string,
  over: Partial<NovoUsuario> & { senha?: string; roleIds?: number[]; grants?: string[]; denies?: string[] } = {},
): Promise<Usuario> {
  const { senha = "senha-correta-123", roleIds = [], grants = [], denies = [], ...rest } = over;
  const u = await h.uow.repos.usuarios.create({
    empresaId, nome: email.split("@")[0], email, passwordHash: await h.hasher.hash(senha), isEmpresaAdmin: false, mustChangePassword: false, ...rest,
  });
  if (empresaId !== null) {
    await h.uow.repos.usuarios.replaceRoles(empresaId, u.id, roleIds, null);
    await h.uow.repos.usuarios.replaceOverrides(empresaId, u.id, grants, denies, null);
  }
  return (await h.uow.repos.usuarios.findByIdAny(u.id))!;
}

export const seedSuperAdmin = (h: Harness, email = "root@plataforma.com", senha = "super-senha-123") =>
  seedUsuario(h, null, email, { isSuperAdmin: true, senha });
