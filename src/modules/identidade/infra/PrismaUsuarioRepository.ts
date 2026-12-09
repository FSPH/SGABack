import type { Prisma } from "@prisma/client";
import { identidadeError } from "../domain/errors.ts";
import { Usuario } from "../domain/usuario.ts";
import type { NovoUsuario, UsuarioListQuery, UsuarioPatch, UsuarioRepository } from "../application/ports.ts";
import { isPrismaCode, type Db } from "./prismaDb.ts";

const INCLUDE = { roles: { select: { roleId: true } }, overrides: { select: { permissionKey: true, effect: true } } } as const;
type Row = Prisma.UserGetPayload<{ include: typeof INCLUDE }>;

/** Mensagem genérica (409): o e-mail é único na plataforma inteira; ver docs/identidade.md (trade-off). */
export const EMAIL_IN_USE_MSG = "Este e-mail já está em uso";

const OVERRIDE_GRANT = "GRANT"; // CHECK user_permission_overrides_effect_check
const OVERRIDE_DENY = "DENY";

function toUsuario(row: Row): Usuario {
  return new Usuario({
    id: row.id,
    empresaId: row.empresaOperadoraId,
    nome: row.nome,
    email: row.email,
    passwordHash: row.passwordHash,
    isActive: row.isActive,
    isSuperAdmin: row.isSuperAdmin,
    isEmpresaAdmin: row.isEmpresaAdmin,
    mustChangePassword: row.mustChangePassword,
    lastLoginAt: row.lastLoginAt,
    failedAttempts: row.failedAttempts,
    lockedUntil: row.lockedUntil,
    permissionsVersion: row.permissionsVersion,
    roleIds: row.roles.map((r) => r.roleId),
    grants: row.overrides.filter((o) => o.effect === OVERRIDE_GRANT).map((o) => o.permissionKey),
    denies: row.overrides.filter((o) => o.effect === OVERRIDE_DENY).map((o) => o.permissionKey),
  });
}

/** Todas as consultas levam empresaOperadoraId explícito (null = super-admin). */
export class PrismaUsuarioRepository implements UsuarioRepository {
  constructor(private readonly db: Db) {}

  /** Global por desenho (login unificado): usa lower(email) = lower($1), coberto por users_email_lower_key. Só a identidade chega aqui (rootDb). */
  async findByEmailGlobal(email: string): Promise<Usuario | null> {
    const row = await this.db.user.findFirst({ where: { email: { equals: email, mode: "insensitive" } }, include: INCLUDE });
    return row ? toUsuario(row) : null;
  }

  async findSuperAdminByEmail(email: string): Promise<Usuario | null> {
    const row = await this.db.user.findFirst({ where: { empresaOperadoraId: null, isSuperAdmin: true, email }, include: INCLUDE });
    return row ? toUsuario(row) : null;
  }

  async findById(empresaId: number | null, id: number): Promise<Usuario | null> {
    const row = await this.db.user.findFirst({ where: { id, empresaOperadoraId: empresaId }, include: INCLUDE });
    return row ? toUsuario(row) : null;
  }

  async findByIdAny(id: number): Promise<Usuario | null> {
    const row = await this.db.user.findUnique({ where: { id }, include: INCLUDE });
    return row ? toUsuario(row) : null;
  }

  async listByEmpresa(empresaId: number, query: UsuarioListQuery): Promise<{ items: Usuario[]; total: number }> {
    const where: Prisma.UserWhereInput = {
      empresaOperadoraId: empresaId,
      ...(query.busca ? { OR: [{ nome: { contains: query.busca, mode: "insensitive" } }, { email: { contains: query.busca, mode: "insensitive" } }] } : {}),
    };
    const [rows, total] = await Promise.all([
      this.db.user.findMany({ where, include: INCLUDE, orderBy: [{ nome: "asc" }, { id: "asc" }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
      this.db.user.count({ where }),
    ]);
    return { items: rows.map(toUsuario), total };
  }

  async create(novo: NovoUsuario): Promise<Usuario> {
    try {
      const row = await this.db.user.create({
        data: {
          empresaOperadoraId: novo.empresaId, nome: novo.nome, email: novo.email, passwordHash: novo.passwordHash,
          isSuperAdmin: novo.isSuperAdmin ?? false, isEmpresaAdmin: novo.isEmpresaAdmin, mustChangePassword: novo.mustChangePassword,
        },
        include: INCLUDE,
      });
      return toUsuario(row);
    } catch (err) {
      if (isPrismaCode(err, "P2002")) throw identidadeError.conflict("EMAIL_IN_USE", EMAIL_IN_USE_MSG);
      throw err;
    }
  }

  async update(empresaId: number | null, id: number, patch: UsuarioPatch): Promise<Usuario | null> {
    const { bumpVersion, ...fields } = patch;
    try {
      const result = await this.db.user.updateMany({
        where: { id, empresaOperadoraId: empresaId },
        data: { ...fields, ...(bumpVersion ? { permissionsVersion: { increment: 1 } } : {}) },
      });
      if (result.count === 0) return null;
    } catch (err) {
      if (isPrismaCode(err, "P2002")) throw identidadeError.conflict("EMAIL_IN_USE", EMAIL_IN_USE_MSG);
      throw err;
    }
    return this.findById(empresaId, id);
  }

  async replaceRoles(empresaId: number, userId: number, roleIds: readonly number[], assignedBy: number | null): Promise<void> {
    // A FK composta (user, empresa)/(role, empresa) do banco impede cruzar empresas; o deleteMany também filtra a empresa.
    await this.db.userRole.deleteMany({ where: { userId, empresaOperadoraId: empresaId } });
    if (roleIds.length > 0) {
      await this.db.userRole.createMany({ data: roleIds.map((roleId) => ({ userId, roleId, empresaOperadoraId: empresaId, assignedBy })) });
    }
  }

  async replaceOverrides(empresaId: number, userId: number, grants: readonly string[], denies: readonly string[], createdBy: number | null): Promise<void> {
    const dono = await this.db.user.findFirst({ where: { id: userId, empresaOperadoraId: empresaId }, select: { id: true } });
    if (!dono) throw identidadeError.notFound("Usuário não encontrado");
    await this.db.userPermissionOverride.deleteMany({ where: { userId } });
    const data = [
      ...grants.map((permissionKey) => ({ userId, permissionKey, effect: OVERRIDE_GRANT, createdBy })),
      ...denies.map((permissionKey) => ({ userId, permissionKey, effect: OVERRIDE_DENY, createdBy })),
    ];
    if (data.length > 0) await this.db.userPermissionOverride.createMany({ data });
  }

  async bumpVersionByRole(empresaId: number, roleId: number): Promise<void> {
    await this.db.user.updateMany({
      where: { empresaOperadoraId: empresaId, roles: { some: { roleId, empresaOperadoraId: empresaId } } },
      data: { permissionsVersion: { increment: 1 } },
    });
  }

  async bumpVersionByEmpresa(empresaId: number): Promise<void> {
    await this.db.user.updateMany({ where: { empresaOperadoraId: empresaId }, data: { permissionsVersion: { increment: 1 } } });
  }

  async lockActiveAdmins(empresaId: number): Promise<number[]> {
    const rows = await this.db.$queryRaw<{ id: number }[]>`
      SELECT id FROM users
      WHERE empresa_operadora_id = ${empresaId} AND is_empresa_admin = true AND is_active = true
      ORDER BY id FOR UPDATE`;
    return rows.map((r) => r.id);
  }

  async lockById(id: number): Promise<Usuario | null> {
    await this.db.$queryRaw`SELECT id FROM users WHERE id = ${id} FOR UPDATE`;
    return this.findByIdAny(id);
  }

  async saveLoginState(u: Usuario): Promise<void> {
    await this.db.user.updateMany({
      where: { id: u.id, empresaOperadoraId: u.empresaId },
      data: { failedAttempts: u.failedAttempts, lockedUntil: u.lockedUntil, lastLoginAt: u.lastLoginAt },
    });
  }
}
