import { describe, it, expect, vi } from "vitest";
import { assertTenantRefs, requireInTenant, InvalidReferenceError } from "./tenantRefs.ts";
import { NotFoundError } from "../../../platform/http/clientError.ts";

/** Cliente simulado: `exist` = ids que pertencem à empresa do contexto (o db() escopado só os enxerga). */
const client = (exist: Record<string, number[]>) => {
  const count = vi.fn();
  const make = (kind: string) => ({
    count: async ({ where }: any) => {
      count(kind, where);
      const ids: number[] = where.id.in ?? [where.id];
      return ids.filter((id) => (exist[kind] ?? []).includes(id)).length;
    },
  });
  return { c: { unit: make("unit"), service: make("service"), room: make("room"), totem: make("totem"), workflow: make("workflow") } as any, count };
};

describe("assertTenantRefs", () => {
  it("passa quando todos os ids existem na empresa (sem repetição na consulta)", async () => {
    const { c, count } = client({ service: [1, 2], room: [5] });
    await expect(assertTenantRefs({ service: [1, 2, 2], room: [5] }, c)).resolves.toBeUndefined();
    expect(count).toHaveBeenCalledWith("service", { id: { in: [1, 2] } });
  });

  it("ignora null/undefined e listas vazias (nada a validar, nenhuma consulta)", async () => {
    const { c, count } = client({});
    await assertTenantRefs({ unit: [null, undefined], service: [] }, c);
    expect(count).not.toHaveBeenCalled();
  });

  it("id de outra empresa (ou inexistente) => 422 INVALID_REFERENCE, igual nos dois casos", async () => {
    const { c } = client({ unit: [1] });
    const err = await assertTenantRefs({ unit: [1, 99] }, c).catch((e) => e);
    expect(err).toBeInstanceOf(InvalidReferenceError);
    expect(err).toMatchObject({ status: 422, code: "INVALID_REFERENCE", kind: "unit" });
    expect(err.message).toMatch(/unidade/);
  });

  it.each([["1"], [0], [-3], [1.5], [NaN], [true]])("valor inesperado %s nunca passa e nem consulta o banco", async (bad) => {
    const { c, count } = client({ room: [1] });
    await expect(assertTenantRefs({ room: [bad as never] }, c)).rejects.toBeInstanceOf(InvalidReferenceError);
    expect(count).not.toHaveBeenCalled();
  });
});

describe("requireInTenant", () => {
  it("recurso da empresa passa; de outra empresa/inexistente => 404", async () => {
    const { c } = client({ room: [7] });
    await expect(requireInTenant("room", 7, c)).resolves.toBeUndefined();
    const err = await requireInTenant("room", 8, c).catch((e) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err.status).toBe(404);
    expect(err.message).toMatch(/Sala/);
  });
});
