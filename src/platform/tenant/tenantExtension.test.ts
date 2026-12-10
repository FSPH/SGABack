import { describe, it, expect, vi } from "vitest";
import { createTenantQueryHandler } from "./tenantExtension.ts";
import { runUnscoped, runWithTenant, TenantContextError } from "./tenantContext.ts";

const scoped = new Set(["Unit"]);

describe("extensão de tenant (handler)", () => {
  it("model fora de SCOPED_MODELS passa direto, mesmo sem contexto", async () => {
    const query = vi.fn().mockResolvedValue("r");
    const handler = createTenantQueryHandler(scoped);
    expect(await handler({ model: "Ticket", operation: "findMany", args: { a: 1 }, query })).toBe("r");
    expect(query).toHaveBeenCalledWith({ a: 1 });
  });

  it("sem model (operação raw) passa direto", async () => {
    const query = vi.fn().mockResolvedValue(1);
    await createTenantQueryHandler(scoped)({ operation: "$queryRaw", args: 1, query });
    expect(query).toHaveBeenCalledWith(1);
  });

  it("model escopado SEM contexto lança e não consulta o banco (fail-closed)", async () => {
    const query = vi.fn();
    await expect(createTenantQueryHandler(scoped)({ model: "Unit", operation: "findMany", args: {}, query })).rejects.toThrow(TenantContextError);
    expect(query).not.toHaveBeenCalled();
  });

  it("model escopado com contexto recebe args reescritos", async () => {
    const query = vi.fn().mockResolvedValue([]);
    await runWithTenant(5, () => createTenantQueryHandler(scoped)({ model: "Unit", operation: "findMany", args: { where: { isActive: true } }, query }));
    expect(query).toHaveBeenCalledWith({ where: { isActive: true, AND: [{ empresaOperadoraId: 5 }] } });
  });

  it("runUnscoped desliga o filtro", async () => {
    const query = vi.fn().mockResolvedValue([]);
    await runUnscoped(() => createTenantQueryHandler(scoped)({ model: "Unit", operation: "findMany", args: { x: 1 }, query }));
    expect(query).toHaveBeenCalledWith({ x: 1 });
  });

  it("o padrão (SCOPED_MODELS) cobre Chamada e Captação: sem contexto falha fechado; só o catálogo global de auditoria e a identidade passam direto", async () => {
    const query = vi.fn().mockResolvedValue([]);
    await expect(createTenantQueryHandler()({ model: "Ticket", operation: "findMany", args: { x: 1 }, query })).rejects.toThrow(TenantContextError);
    await expect(createTenantQueryHandler()({ model: "CaptacaoAgenda", operation: "findMany", args: { x: 1 }, query })).rejects.toThrow(TenantContextError);
    await expect(createTenantQueryHandler()({ model: "CaptacaoResposta", operation: "findMany", args: { x: 1 }, query })).rejects.toThrow(TenantContextError);
    expect(query).not.toHaveBeenCalled();
    await createTenantQueryHandler()({ model: "CaptacaoAuditAction", operation: "findMany", args: { x: 1 }, query });
    expect(query).toHaveBeenCalledWith({ x: 1 });
  });
});
