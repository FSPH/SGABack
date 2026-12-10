import type { Prisma } from "@prisma/client";
import { identidadeError } from "../domain/errors.ts";
import type { NovoRole, RoleRecord, RoleRepository } from "../application/ports.ts";
import { isPrismaCode, type Db } from "./prismaDb.ts";

const INCLUDE = { permissions: { select: { permissionKey: true } }, _count: { select: { users: true } } } as const;
type Row = Prisma.RoleGetPayload<{ include: typeof INCLUDE }>;

const toRecord = (r: Row): RoleRecord => ({
  id: r.id,
  empresaId: r.empresaOperadoraId,
  nome: r.nome,
  descricao: r.descricao,
  permissoes: r.permissions.map((p) => p.permissionKey),
  usuarios: r._count.users,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

const nameConflict = () => identidadeError.conflict("ROLE_NAME_IN_USE", "Já existe um papel com este nome nesta empresa");

/** Papéis por empresa; toda query leva empresaOperadoraId explícito. */
export class PrismaRoleRepository implements RoleRepository {
  constructor(private readonly db: Db) {}

  async list(empresaId: number): Promise<RoleRecord[]> {
    const rows = await this.db.role.findMany({ where: { empresaOperadoraId: empresaId }, include: INCLUDE, orderBy: [{ nome: "asc" }, { id: "asc" }] });
    return rows.map(toRecord);
  }

  async findById(empresaId: number, id: number): Promise<RoleRecord | null> {
    const row = await this.db.role.findFirst({ where: { id, empresaOperadoraId: empresaId }, include: INCLUDE });
    return row ? toRecord(row) : null;
  }

  async findByIds(empresaId: number, ids: readonly number[], opts?: { lock?: "share" }): Promise<RoleRecord[]> {
    if (ids.length === 0) return [];
    if (opts?.lock === "share") {
      await this.db.$queryRaw`SELECT id FROM roles WHERE empresa_operadora_id = ${empresaId} AND id = ANY(${[...ids]}::int[]) ORDER BY id FOR SHARE`;
    }
    const rows = await this.db.role.findMany({ where: { empresaOperadoraId: empresaId, id: { in: [...ids] } }, include: INCLUDE });
    return rows.map(toRecord);
  }

  async lockById(empresaId: number, id: number): Promise<RoleRecord | null> {
    const rows = await this.db.$queryRaw<{ id: number }[]>`SELECT id FROM roles WHERE id = ${id} AND empresa_operadora_id = ${empresaId} FOR UPDATE`;
    return rows.length === 0 ? null : this.findById(empresaId, id);
  }

  async create(empresaId: number, novo: NovoRole): Promise<RoleRecord> {
    try {
      const row = await this.db.role.create({
        data: {
          empresaOperadoraId: empresaId, nome: novo.nome, descricao: novo.descricao,
          permissions: { create: novo.permissoes.map((permissionKey) => ({ permissionKey })) },
        },
        include: INCLUDE,
      });
      return toRecord(row);
    } catch (err) {
      if (isPrismaCode(err, "P2002")) throw nameConflict();
      throw err;
    }
  }

  async update(empresaId: number, id: number, patch: Partial<NovoRole>): Promise<RoleRecord | null> {
    try {
      const result = await this.db.role.updateMany({
        where: { id, empresaOperadoraId: empresaId },
        data: { ...(patch.nome !== undefined ? { nome: patch.nome } : {}), ...(patch.descricao !== undefined ? { descricao: patch.descricao } : {}) },
      });
      if (result.count === 0) return null;
    } catch (err) {
      if (isPrismaCode(err, "P2002")) throw nameConflict();
      throw err;
    }
    if (patch.permissoes) {
      await this.db.rolePermission.deleteMany({ where: { roleId: id } });
      if (patch.permissoes.length > 0) {
        await this.db.rolePermission.createMany({ data: patch.permissoes.map((permissionKey) => ({ roleId: id, permissionKey })) });
      }
    }
    return this.findById(empresaId, id);
  }

  async delete(empresaId: number, id: number): Promise<boolean> {
    const result = await this.db.role.deleteMany({ where: { id, empresaOperadoraId: empresaId } });
    return result.count > 0;
  }

  async countUsers(empresaId: number, roleId: number): Promise<number> {
    return this.db.userRole.count({ where: { roleId, empresaOperadoraId: empresaId } });
  }
}
