import { describe, expect, it, vi } from "vitest";
import { PrismaAuditRepository } from "./PrismaAuditRepository.ts";
import { PrismaCatalogoRepository } from "./PrismaCatalogoRepository.ts";
import { PrismaReguaRepository } from "./PrismaReguaRepository.ts";

// Garantias dos repositórios sem banco: mapeamento (centavos, brl/month), unicidade (P2002) e que a régua global é a linha com empresa NULL.
// O comportamento real contra Postgres (CHECKs, índice parcial) fica para teste em banco descartável.
const p2002 = Object.assign(new Error("unique"), { code: "P2002" });
const NOW = new Date("2026-12-09T12:00:00Z");
const delegate = () => ({ findMany: vi.fn(async () => []), findUnique: vi.fn(async () => null), findFirst: vi.fn(async () => null), create: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })) });
const fakeDb = (): any => ({ billingModule: delegate(), billingModulePrice: delegate(), billingRegua: delegate(), billingAuditLog: delegate() });

const rowModulo = { id: 1, code: "chamada", nome: "Chamada", descricao: null, permissionModules: ["app.acessar"], ativo: true, ordem: 10, createdAt: NOW, updatedAt: NOW };
const rowPreco = { id: 5, moduleId: 1, amountCents: 9900, currency: "brl", interval: "month", isCurrent: true, motivo: "x", createdBy: 3, createdAt: NOW };

describe("PrismaCatalogoRepository", () => {
  it("list traz o preço corrente (is_current) e ordena por ordem, id", async () => {
    const db = fakeDb();
    db.billingModule.findMany.mockResolvedValueOnce([{ ...rowModulo, prices: [rowPreco] }, { ...rowModulo, id: 2, prices: [] }]);
    const r = await new PrismaCatalogoRepository(db).list();
    expect(db.billingModule.findMany.mock.calls[0][0]).toMatchObject({ include: { prices: { where: { isCurrent: true }, take: 1 } }, orderBy: [{ ordem: "asc" }, { id: "asc" }] });
    expect(r[0].precoAtual).toEqual({ id: 5, moduloId: 1, amountCents: 9900, currency: "brl", interval: "month", isCurrent: true, motivo: "x", createdBy: 3, createdAt: NOW });
    expect(r[1].precoAtual).toBeNull();
  });

  it("findById: null quando não existe; com preço quando existe", async () => {
    const db = fakeDb();
    const repo = new PrismaCatalogoRepository(db);
    expect(await repo.findById(1)).toBeNull();
    db.billingModule.findUnique.mockResolvedValueOnce({ ...rowModulo, prices: [rowPreco] });
    expect((await repo.findById(1))!.precoAtual!.amountCents).toBe(9900);
  });

  it("create: P2002 vira conflito MODULO_CODE_IN_USE; outros erros propagam", async () => {
    const db = fakeDb();
    const repo = new PrismaCatalogoRepository(db);
    const novo = { code: "chamada", nome: "Chamada", descricao: null, permissionModules: ["app.acessar"], ativo: true, ordem: 10 };
    db.billingModule.create.mockResolvedValueOnce(rowModulo);
    expect((await repo.create(novo)).code).toBe("chamada");
    db.billingModule.create.mockRejectedValueOnce(p2002);
    await expect(repo.create(novo)).rejects.toMatchObject({ kind: "conflict", code: "MODULO_CODE_IN_USE" });
    db.billingModule.create.mockRejectedValueOnce(new Error("boom"));
    await expect(repo.create(novo)).rejects.toThrow("boom");
  });

  it("update: por id; 0 linhas => null; nunca envia o code", async () => {
    const db = fakeDb();
    const repo = new PrismaCatalogoRepository(db);
    db.billingModule.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await repo.update(9, { nome: "Novo" })).toBeNull();
    db.billingModule.findUnique.mockResolvedValueOnce(rowModulo);
    expect(await repo.update(1, { nome: "Novo", permissionModules: ["a.b"] })).toMatchObject({ id: 1 });
    expect(db.billingModule.updateMany.mock.calls[1][0]).toEqual({ where: { id: 1 }, data: { nome: "Novo", permissionModules: ["a.b"] } });
    db.billingModule.findUnique.mockResolvedValueOnce(null);
    expect(await repo.update(1, { ativo: false })).toBeNull();
  });

  it("preços: histórico mais novo primeiro; aposenta só o corrente do módulo; cria brl/month corrente; P2002 => PRECO_CONCORRENTE", async () => {
    const db = fakeDb();
    const repo = new PrismaCatalogoRepository(db);
    db.billingModulePrice.findMany.mockResolvedValueOnce([rowPreco]);
    expect(await repo.listPrecos(1)).toHaveLength(1);
    expect(db.billingModulePrice.findMany.mock.calls[0][0]).toEqual({ where: { moduleId: 1 }, orderBy: { id: "desc" } });
    await repo.aposentarPrecoAtual(1);
    expect(db.billingModulePrice.updateMany.mock.calls[0][0]).toEqual({ where: { moduleId: 1, isCurrent: true }, data: { isCurrent: false } });
    db.billingModulePrice.create.mockResolvedValueOnce(rowPreco);
    await repo.criarPreco({ moduloId: 1, amountCents: 9900, motivo: "x", createdBy: 3 });
    expect(db.billingModulePrice.create.mock.calls[0][0].data).toEqual({ moduleId: 1, amountCents: 9900, currency: "brl", interval: "month", isCurrent: true, motivo: "x", createdBy: 3 });
    db.billingModulePrice.create.mockRejectedValueOnce(p2002);
    await expect(repo.criarPreco({ moduloId: 1, amountCents: 1, motivo: "x", createdBy: null })).rejects.toMatchObject({ code: "PRECO_CONCORRENTE" });
    db.billingModulePrice.create.mockRejectedValueOnce(new Error("boom"));
    await expect(repo.criarPreco({ moduloId: 1, amountCents: 1, motivo: "x", createdBy: null })).rejects.toThrow("boom");
  });
});

describe("PrismaReguaRepository", () => {
  const regua = { trialDays: 14, diasAviso: 0, diasRestrita: 10, diasSuspensa: 30, diasCortada: 60, staleHours: 48 };

  it("getGlobal lê a linha com empresa NULL; ausente ou incompleta => null", async () => {
    const db = fakeDb();
    const repo = new PrismaReguaRepository(db);
    expect(await repo.getGlobal()).toBeNull();
    expect(db.billingRegua.findFirst.mock.calls[0][0]).toEqual({ where: { empresaId: null } });
    db.billingRegua.findFirst.mockResolvedValueOnce({ id: 1, empresaId: null, ...regua, diasCortada: null });
    expect(await repo.getGlobal()).toBeNull();
    db.billingRegua.findFirst.mockResolvedValueOnce({ id: 1, empresaId: null, ...regua });
    expect(await repo.getGlobal()).toEqual(regua);
  });

  it("saveGlobal atualiza a linha global; se não existe, cria", async () => {
    const db = fakeDb();
    const repo = new PrismaReguaRepository(db);
    await repo.saveGlobal(regua, 4);
    expect(db.billingRegua.updateMany.mock.calls[0][0]).toEqual({ where: { empresaId: null }, data: { ...regua, updatedBy: 4 } });
    expect(db.billingRegua.create).not.toHaveBeenCalled();
    db.billingRegua.updateMany.mockResolvedValueOnce({ count: 0 });
    await repo.saveGlobal(regua, null);
    expect(db.billingRegua.create.mock.calls[0][0]).toEqual({ data: { empresaId: null, ...regua, updatedBy: null } });
  });
});

describe("PrismaAuditRepository / PrismaUnitOfWork", () => {
  it("grava empresa (null = global), ator, ação, motivo e detalhes", async () => {
    const db = fakeDb();
    await new PrismaAuditRepository(db).record({ empresaId: null, actorUserId: 3, action: "preco.criado", motivo: "m", details: { a: 1 } });
    expect(db.billingAuditLog.create.mock.calls[0][0]).toEqual({ data: { empresaId: null, actorUserId: 3, action: "preco.criado", motivo: "m", details: { a: 1 } } });
    await new PrismaAuditRepository(db).record({ empresaId: 2, actorUserId: null, action: "regua.atualizada", motivo: null, details: null });
    expect(db.billingAuditLog.create.mock.calls[1][0].data).toMatchObject({ empresaId: 2, details: undefined });
  });
});

describe("PrismaUnitOfWork", () => {
  it("run usa UMA transação para todos os repositórios; repos usa o client raiz", async () => {
    const tx = fakeDb();
    const root = { ...fakeDb(), $transaction: vi.fn(async (fn: (t: unknown) => unknown) => fn(tx)) };
    vi.resetModules();
    vi.doMock("../../../platform/db/prisma.ts", () => ({ dbUnscoped: () => root }));
    const { PrismaUnitOfWork: Uow } = await import("./PrismaUnitOfWork.ts");
    const uow = new Uow();
    await uow.run(async (repos) => {
      await repos.regua.getGlobal();
      await repos.auditoria.record({ empresaId: null, actorUserId: null, action: "regua.atualizada", motivo: null, details: null });
    });
    expect(tx.billingRegua.findFirst).toHaveBeenCalledTimes(1);
    expect(tx.billingAuditLog.create).toHaveBeenCalledTimes(1);
    expect(root.$transaction).toHaveBeenCalledTimes(1);
    await uow.repos.regua.getGlobal();
    expect(root.billingRegua.findFirst).toHaveBeenCalledTimes(1);
    vi.doUnmock("../../../platform/db/prisma.ts");
  });
});
