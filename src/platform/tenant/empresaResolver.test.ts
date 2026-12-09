import { beforeEach, describe, expect, it, vi } from "vitest";

const unscoped = vi.hoisted(() => ({ empresaOperadora: { findFirst: vi.fn() } }));
vi.mock("../db/prisma.ts", () => ({ db: vi.fn(), dbUnscoped: () => unscoped }));

import { resolveActiveEmpresaBySlug } from "./empresaResolver.ts";

describe("resolveActiveEmpresaBySlug", () => {
  beforeEach(() => vi.resetAllMocks());

  it("devolve o id da empresa ATIVA", async () => {
    unscoped.empresaOperadora.findFirst.mockResolvedValue({ id: 5 });
    expect(await resolveActiveEmpresaBySlug("alfa")).toBe(5);
    expect(unscoped.empresaOperadora.findFirst).toHaveBeenCalledWith({ where: { slug: "alfa", isActive: true }, select: { id: true } });
  });

  it("inexistente/inativa => null", async () => {
    unscoped.empresaOperadora.findFirst.mockResolvedValue(null);
    expect(await resolveActiveEmpresaBySlug("alfa")).toBeNull();
  });

  it.each(["", "ALFA", "-a", "a b", "a/../b", "x".repeat(64)])("slug malformado %j => null sem tocar o banco", async (slug) => {
    expect(await resolveActiveEmpresaBySlug(slug)).toBeNull();
    expect(unscoped.empresaOperadora.findFirst).not.toHaveBeenCalled();
  });
});
