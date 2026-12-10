import { describe, it, expect, vi } from "vitest";

const findMany = vi.fn();
vi.mock("../db/prisma.ts", () => ({ dbUnscoped: () => ({ empresaOperadora: { findMany } }) }));

const { registerAccessGate, resetAccessGate } = await import("../billing/accessGate.ts");
const { runWithTenant, currentEmpresaId, runUnscoped, isUnscoped, hasTenantContext, forEachEmpresa, TenantContextError } = await import("./tenantContext.ts");

describe("tenantContext", () => {
  it("currentEmpresaId lança sem contexto (fail-closed)", () => {
    expect(() => currentEmpresaId()).toThrow(TenantContextError);
    expect(hasTenantContext()).toBe(false);
  });

  it("runWithTenant expõe a empresa, inclusive através de await", async () => {
    await runWithTenant(7, async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 1));
      expect(currentEmpresaId()).toBe(7);
      expect(hasTenantContext()).toBe(true);
    });
    expect(() => currentEmpresaId()).toThrow(TenantContextError);
  });

  it("contextos aninhados e concorrentes não vazam entre si", async () => {
    const seen = await Promise.all([
      runWithTenant(1, async () => { await new Promise((r) => setTimeout(r, 5)); return currentEmpresaId(); }),
      runWithTenant(2, async () => currentEmpresaId()),
    ]);
    expect(seen).toEqual([1, 2]);
    expect(runWithTenant(1, () => runWithTenant(3, () => currentEmpresaId()))).toBe(3);
  });

  it("rejeita empresa inválida", () => {
    expect(() => runWithTenant(0, () => 1)).toThrow(TenantContextError);
    expect(() => runWithTenant(1.5, () => 1)).toThrow(TenantContextError);
    expect(() => runWithTenant(NaN, () => 1)).toThrow(TenantContextError);
  });

  it("runUnscoped marca o escopo e remove a empresa", () => {
    expect(isUnscoped()).toBe(false);
    runWithTenant(4, () => {
      runUnscoped(() => {
        expect(isUnscoped()).toBe(true);
        expect(() => currentEmpresaId()).toThrow(TenantContextError);
      });
      expect(isUnscoped()).toBe(false);
      expect(currentEmpresaId()).toBe(4);
    });
  });

  it("forEachEmpresa roda por empresa ativa, cada uma no seu contexto, e isola falhas", async () => {
    findMany.mockResolvedValue([{ id: 1 }, { id: 2 }, { id: 3 }]);
    const seen: number[] = [];
    const errors: Array<[number, unknown]> = [];
    await forEachEmpresa(
      async (id) => {
        expect(currentEmpresaId()).toBe(id);
        if (id === 2) throw new Error("boom");
        seen.push(id);
      },
      (id, e) => errors.push([id, e]),
    );
    expect(findMany).toHaveBeenCalledWith({ where: { isActive: true }, select: { id: true }, orderBy: { id: "asc" } });
    expect(seen).toEqual([1, 3]);
    expect(errors).toHaveLength(1);
    expect(errors[0][0]).toBe(2);
  });

  it("forEachEmpresa usa console.error por padrão", async () => {
    findMany.mockResolvedValue([{ id: 9 }]);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await forEachEmpresa(() => { throw new Error("x"); });
    expect(err).toHaveBeenCalledWith(expect.stringContaining("empresa 9"));
    err.mockRestore();
  });
});

describe("forEachEmpresa com surface jobs (gate de cobrança)", () => {
  it("pula as empresas que o gate não libera para jobs; sem a opção roda todas; erro do gate libera (fail-open)", async () => {
    findMany.mockResolvedValue([{ id: 1 }, { id: 2 }, { id: 3 }]);
    registerAccessGate({
      check: async (id, surface) => {
        if (id === 3) throw new Error("banco fora");
        return id === 2 ? { allowed: false, state: "SUSPENSA", code: "BILLING_SUSPENDED", message: "x" } : { allowed: true, state: "ATIVA" };
      },
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const jobs: number[] = [];
      await forEachEmpresa(async (id) => void jobs.push(id), undefined, { surface: "jobs" });
      expect(jobs).toEqual([1, 3]);
      const todas: number[] = [];
      await forEachEmpresa(async (id) => void todas.push(id));
      expect(todas).toEqual([1, 2, 3]);
    } finally {
      resetAccessGate();
      vi.restoreAllMocks();
    }
  });
});
