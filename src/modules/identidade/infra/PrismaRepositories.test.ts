import { describe, expect, it, vi } from "vitest";
import { PrismaAuditRepository } from "./PrismaAuditRepository.ts";
import { PrismaEmpresaRepository } from "./PrismaEmpresaRepository.ts";
import { PrismaPermissionTableRepository } from "./PrismaPermissionTableRepository.ts";
import { PrismaRoleRepository } from "./PrismaRoleRepository.ts";
import { PrismaSessionRepository } from "./PrismaSessionRepository.ts";
import { PrismaUsuarioRepository } from "./PrismaUsuarioRepository.ts";
import { Usuario } from "../domain/usuario.ts";

// Garantias dos repositórios sem banco: empresaOperadoraId EXPLÍCITO em toda consulta, mapeamento de unicidade (P2002) e valores
// aceitos pelos CHECKs. O comportamento real contra Postgres está em identidade.pg.test.ts (IDENTIDADE_TEST_DATABASE_URL).
const p2002 = (target?: string[]) => Object.assign(new Error("unique"), { code: "P2002", meta: { target } });
const delegate = () => ({
  findFirst: vi.fn(async () => null), findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []), count: vi.fn(async () => 0),
  create: vi.fn(), update: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })), deleteMany: vi.fn(async () => ({ count: 1 })),
  createMany: vi.fn(), upsert: vi.fn(),
});
function fakeDb(): any {
  const db: any = {
    user: delegate(), role: delegate(), userRole: delegate(), userPermissionOverride: delegate(), rolePermission: delegate(),
    empresaOperadora: delegate(), refreshToken: delegate(), authAuditLog: delegate(), permission: delegate(),
    $queryRaw: vi.fn(async () => [{ id: 4 }, { id: 9 }]),
  };
  return db;
}
const NOW = new Date("2026-12-09T12:00:00Z");

describe("PrismaUsuarioRepository", () => {
  it("toda leitura filtra a empresa explicitamente (null = super-admin), exceto a busca global de e-mail do login unificado", async () => {
    const db = fakeDb();
    const repo = new PrismaUsuarioRepository(db);
    await repo.findByEmailGlobal("a@b.co");
    await repo.findById(7, 1);
    await repo.findById(null, 1);
    await repo.listByEmpresa(7, { busca: "x", page: 2, pageSize: 10 });
    await repo.findSuperAdminByEmail("root@x.co");
    const wheres = db.user.findFirst.mock.calls.map((c: any[]) => c[0].where);
    expect(wheres[0]).toEqual({ email: { equals: "a@b.co", mode: "insensitive" } }); // global por desenho (e-mail único na plataforma)
    expect(wheres[1]).toEqual({ id: 1, empresaOperadoraId: 7 });
    expect(wheres[2]).toEqual({ id: 1, empresaOperadoraId: null });
    expect(wheres[3]).toMatchObject({ empresaOperadoraId: null, isSuperAdmin: true });
    expect(db.user.findMany.mock.calls[0][0]).toMatchObject({ where: { empresaOperadoraId: 7 }, skip: 10, take: 10 });
  });

  it("update/saveLoginState/bumps: sempre com a empresa no where; bump usa increment", async () => {
    const db = fakeDb();
    db.user.updateMany.mockResolvedValueOnce({ count: 0 });
    const repo = new PrismaUsuarioRepository(db);
    expect(await repo.update(7, 1, { nome: "x", bumpVersion: true })).toBeNull();
    expect(db.user.updateMany.mock.calls[0][0]).toEqual({ where: { id: 1, empresaOperadoraId: 7 }, data: { nome: "x", permissionsVersion: { increment: 1 } } });
    await repo.bumpVersionByEmpresa(7);
    await repo.bumpVersionByRole(7, 3);
    expect(db.user.updateMany.mock.calls[1][0].where).toEqual({ empresaOperadoraId: 7 });
    expect(db.user.updateMany.mock.calls[2][0].where).toMatchObject({ empresaOperadoraId: 7, roles: { some: { roleId: 3, empresaOperadoraId: 7 } } });
    const u = new Usuario({ id: 5, empresaId: 7, nome: "n", email: "e", passwordHash: "h", isActive: true, isSuperAdmin: false, isEmpresaAdmin: false, mustChangePassword: false, lastLoginAt: NOW, failedAttempts: 2, lockedUntil: null, permissionsVersion: 0, roleIds: [], grants: [], denies: [] });
    await repo.saveLoginState(u);
    expect(db.user.updateMany.mock.calls[3][0]).toEqual({ where: { id: 5, empresaOperadoraId: 7 }, data: { failedAttempts: 2, lockedUntil: null, lastLoginAt: NOW } });
  });

  it("P2002 vira EMAIL_IN_USE em create e update; outros erros propagam", async () => {
    const db = fakeDb();
    const repo = new PrismaUsuarioRepository(db);
    db.user.create.mockRejectedValueOnce(p2002());
    await expect(repo.create({ empresaId: 7, nome: "n", email: "e", passwordHash: "h", isEmpresaAdmin: false, mustChangePassword: true })).rejects.toMatchObject({ kind: "conflict", code: "EMAIL_IN_USE" });
    db.user.updateMany.mockRejectedValueOnce(p2002());
    await expect(repo.update(7, 1, { email: "e" })).rejects.toMatchObject({ code: "EMAIL_IN_USE" });
    db.user.create.mockRejectedValueOnce(new Error("boom"));
    await expect(repo.create({ empresaId: 7, nome: "n", email: "e", passwordHash: "h", isEmpresaAdmin: false, mustChangePassword: true })).rejects.toThrow("boom");
  });

  it("papéis e overrides: substituição com empresa/usuário; overrides em MAIÚSCULAS (CHECK); usuário de outra empresa => 404", async () => {
    const db = fakeDb();
    const repo = new PrismaUsuarioRepository(db);
    await repo.replaceRoles(7, 5, [1, 2], 9);
    expect(db.userRole.deleteMany).toHaveBeenCalledWith({ where: { userId: 5, empresaOperadoraId: 7 } });
    expect(db.userRole.createMany.mock.calls[0][0].data).toEqual([
      { userId: 5, roleId: 1, empresaOperadoraId: 7, assignedBy: 9 }, { userId: 5, roleId: 2, empresaOperadoraId: 7, assignedBy: 9 },
    ]);
    db.user.findFirst.mockResolvedValueOnce({ id: 5 });
    await repo.replaceOverrides(7, 5, ["a.ler"], ["b.ler"], 9);
    expect(db.userPermissionOverride.createMany.mock.calls[0][0].data.map((d: any) => d.effect)).toEqual(["GRANT", "DENY"]);
    await expect(repo.replaceOverrides(7, 5, [], [], 9)).rejects.toMatchObject({ kind: "not_found" });
    expect(db.userPermissionOverride.deleteMany).toHaveBeenCalledTimes(1);
  });

  it("locks: FOR UPDATE nos administradores ativos da empresa e na linha do usuário", async () => {
    const db = fakeDb();
    const repo = new PrismaUsuarioRepository(db);
    expect(await repo.lockActiveAdmins(7)).toEqual([4, 9]);
    const sql = (db.$queryRaw.mock.calls[0][0] as string[]).join("?");
    expect(sql).toMatch(/empresa_operadora_id = \?/);
    expect(sql).toMatch(/is_empresa_admin = true AND is_active = true/);
    expect(sql).toMatch(/FOR UPDATE/);
    expect(db.$queryRaw.mock.calls[0].slice(1)).toEqual([7]);
    await repo.lockById(5);
    expect((db.$queryRaw.mock.calls[1][0] as string[]).join("?")).toMatch(/FOR UPDATE/);
  });
});

describe("PrismaRoleRepository", () => {
  it("consultas com empresa explícita; create aninha as permissões; P2002 => ROLE_NAME_IN_USE", async () => {
    const db = fakeDb();
    const repo = new PrismaRoleRepository(db);
    await repo.list(7);
    await repo.findById(7, 1);
    await repo.findByIds(7, [1, 2]);
    expect(await repo.findByIds(7, [])).toEqual([]);
    await repo.countUsers(7, 1);
    await repo.delete(7, 1);
    expect(db.role.findMany.mock.calls[0][0].where).toEqual({ empresaOperadoraId: 7 });
    expect(db.role.findFirst.mock.calls[0][0].where).toEqual({ id: 1, empresaOperadoraId: 7 });
    expect(db.role.findMany.mock.calls[1][0].where).toEqual({ empresaOperadoraId: 7, id: { in: [1, 2] } });
    expect(db.userRole.count).toHaveBeenCalledWith({ where: { roleId: 1, empresaOperadoraId: 7 } });
    expect(db.role.deleteMany).toHaveBeenCalledWith({ where: { id: 1, empresaOperadoraId: 7 } });

    db.role.create.mockRejectedValueOnce(p2002());
    await expect(repo.create(7, { nome: "R", descricao: null, permissoes: ["a.ler"] })).rejects.toMatchObject({ code: "ROLE_NAME_IN_USE" });
    expect(db.role.create.mock.calls[0][0].data).toMatchObject({ empresaOperadoraId: 7, permissions: { create: [{ permissionKey: "a.ler" }] } });
  });

  it("travas: findByIds com lock FOR SHARE e lockById FOR UPDATE, ambos com a empresa explícita", async () => {
    const db = fakeDb();
    const repo = new PrismaRoleRepository(db);
    await repo.findByIds(7, [1, 2], { lock: "share" });
    const share = db.$queryRaw.mock.calls[0];
    expect((share[0] as string[]).join("?")).toMatch(/FROM roles WHERE empresa_operadora_id = \?.*ANY\(\?::int\[\]\).*FOR SHARE/s);
    expect(share.slice(1)).toEqual([7, [1, 2]]);
    expect(await repo.findByIds(7, [], { lock: "share" })).toEqual([]);
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);

    db.$queryRaw.mockResolvedValueOnce([]);
    expect(await repo.lockById(7, 1)).toBeNull(); // inexistente ou de outra empresa
    db.$queryRaw.mockResolvedValueOnce([{ id: 1 }]);
    await repo.lockById(7, 1);
    const upd = db.$queryRaw.mock.calls[1];
    expect((upd[0] as string[]).join("?")).toMatch(/WHERE id = \? AND empresa_operadora_id = \?.*FOR UPDATE/s);
    expect(upd.slice(1)).toEqual([1, 7]);
    expect(db.role.findFirst.mock.calls.at(-1)![0].where).toEqual({ id: 1, empresaOperadoraId: 7 });
  });

  it("update: troca as permissões; papel de outra empresa (count 0) => null sem mexer nas permissões", async () => {
    const db = fakeDb();
    const repo = new PrismaRoleRepository(db);
    db.role.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await repo.update(7, 1, { nome: "x", permissoes: ["a.ler"] })).toBeNull();
    expect(db.rolePermission.deleteMany).not.toHaveBeenCalled();
    await repo.update(7, 1, { permissoes: ["a.ler", "b.ler"] });
    expect(db.role.updateMany.mock.calls[1][0].where).toEqual({ id: 1, empresaOperadoraId: 7 });
    expect(db.rolePermission.deleteMany).toHaveBeenCalledWith({ where: { roleId: 1 } });
    expect(db.rolePermission.createMany.mock.calls[0][0].data).toHaveLength(2);
    db.role.updateMany.mockRejectedValueOnce(p2002());
    await expect(repo.update(7, 1, { nome: "dup" })).rejects.toMatchObject({ code: "ROLE_NAME_IN_USE" });
  });
});

describe("PrismaEmpresaRepository", () => {
  it("P2002 distingue CNPJ de slug; update por id", async () => {
    const db = fakeDb();
    const repo = new PrismaEmpresaRepository(db);
    db.empresaOperadora.create.mockRejectedValueOnce(p2002(["cnpj"]));
    await expect(repo.create({ nome: "n", slug: "s", cnpj: "1", permissoesTeto: [] })).rejects.toMatchObject({ code: "CNPJ_IN_USE" });
    db.empresaOperadora.create.mockRejectedValueOnce(p2002(["slug"]));
    await expect(repo.create({ nome: "n", slug: "s", cnpj: null, permissoesTeto: [] })).rejects.toMatchObject({ code: "SLUG_IN_USE" });
    db.empresaOperadora.create.mockRejectedValueOnce(new Error("x"));
    await expect(repo.create({ nome: "n", slug: "s", cnpj: null, permissoesTeto: [] })).rejects.toThrow("x");
    db.empresaOperadora.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await repo.update(1, { nome: "x" })).toBeNull();
    await repo.update(1, { permissoesTeto: ["a.ler"], isActive: false });
    expect(db.empresaOperadora.updateMany.mock.calls[1][0]).toMatchObject({ where: { id: 1 }, data: { isActive: false, permissoesTeto: ["a.ler"] } });
    await repo.findBySlug("s");
    await repo.list();
    expect(db.empresaOperadora.findUnique).toHaveBeenCalledWith({ where: { slug: "s" } });
  });
});

describe("PrismaSessionRepository", () => {
  it("claim é atômico (revokedAt null); revogações por família/usuário/empresa; família ativa", async () => {
    const db = fakeDb();
    const repo = new PrismaSessionRepository(db);
    db.refreshToken.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await repo.claim(3, NOW)).toBe(false);
    expect(db.refreshToken.updateMany.mock.calls[0][0].where).toEqual({ id: 3, revokedAt: null });
    expect(await repo.claim(3, NOW)).toBe(true);
    await repo.revokeFamily("fam", NOW);
    await repo.revokeAllForUser(5, NOW);
    await repo.revokeAllForEmpresa(7, NOW);
    expect(db.refreshToken.updateMany.mock.calls[2][0].where).toEqual({ familyId: "fam", revokedAt: null });
    expect(db.refreshToken.updateMany.mock.calls[3][0].where).toEqual({ userId: 5, revokedAt: null });
    expect(db.refreshToken.updateMany.mock.calls[4][0].where).toEqual({ revokedAt: null, user: { empresaOperadoraId: 7 } });
    db.refreshToken.count.mockResolvedValueOnce(1);
    expect(await repo.isFamilyActive("fam", NOW)).toBe(true);
    expect(db.refreshToken.count.mock.calls[0][0].where).toEqual({ familyId: "fam", revokedAt: null, expiresAt: { gt: NOW } });
    await repo.linkReplacement(1, 2);
    await repo.findByHash("h");
    db.refreshToken.findUnique.mockResolvedValueOnce({ id: 1, userId: 5, familyId: "fam", expiresAt: NOW, revokedAt: NOW, replacedById: 2, tokenHash: "x" });
    expect(await repo.findById(1)).toEqual({ id: 1, userId: 5, familyId: "fam", expiresAt: NOW, revokedAt: NOW, replacedById: 2 });
    expect(db.refreshToken.findUnique).toHaveBeenLastCalledWith({ where: { id: 1 } });
    expect(await repo.findById(99)).toBeNull();
    expect(db.refreshToken.update).toHaveBeenCalledWith({ where: { id: 1 }, data: { replacedById: 2 } });
  });
});

describe("PrismaAuditRepository / PrismaPermissionTableRepository", () => {
  it("record grava só o necessário; list filtra a empresa e esconde o hash do IP", async () => {
    const db = fakeDb();
    const repo = new PrismaAuditRepository(db);
    await repo.record({ empresaId: 7, event: "login.ok", actorUserId: 1, ipHash: "h" });
    expect(db.authAuditLog.create.mock.calls[0][0].data).toMatchObject({ empresaOperadoraId: 7, event: "login.ok", actorUserId: 1, targetUserId: null, ipHash: "h" });
    db.authAuditLog.findMany.mockResolvedValueOnce([{ id: 10n, at: NOW, empresaOperadoraId: 7, event: "login.ok", actorUserId: 1, targetUserId: null, ipHash: "h", details: { a: 1 } }]);
    db.authAuditLog.count.mockResolvedValueOnce(1);
    const r = await repo.list(7, { page: 1, pageSize: 20, event: "login.ok" });
    expect(db.authAuditLog.findMany.mock.calls[0][0].where).toEqual({ empresaOperadoraId: 7, event: "login.ok" });
    expect(r).toMatchObject({ total: 1, items: [{ id: "10", ipHash: null, details: { a: 1 } }] });
    await repo.list(null, { page: 1, pageSize: 20 }); // trilha da plataforma (eventos sem empresa)
    expect(db.authAuditLog.findMany.mock.calls[1][0].where).toEqual({ empresaOperadoraId: null });
  });

  it("sync faz upsert de cada chave com platformOnly", async () => {
    const db = fakeDb();
    await new PrismaPermissionTableRepository(db).sync([{ key: "a.ler", descricao: "d", module: "m" }, { key: "p.x", descricao: "d", module: "m", platformOnly: true }]);
    expect(db.permission.upsert).toHaveBeenCalledTimes(2);
    expect(db.permission.upsert.mock.calls[1][0].create).toMatchObject({ key: "p.x", modulo: "m", platformOnly: true });
  });
});
