import { afterEach, describe, expect, it, vi } from "vitest";
import { notifyEmpresaCreated, registerEmpresaLifecycle, resetEmpresaLifecycle } from "./empresaLifecycle.ts";

afterEach(() => {
  resetEmpresaLifecycle();
  vi.restoreAllMocks();
});

describe("empresaLifecycle", () => {
  it("sem hook registrado não faz nada", async () => {
    await expect(notifyEmpresaCreated(1)).resolves.toBeUndefined();
  });

  it("chama o hook com o id; falha do hook só vai para o log (nunca lança)", async () => {
    const onEmpresaCreated = vi.fn().mockResolvedValue(undefined);
    registerEmpresaLifecycle({ onEmpresaCreated });
    await notifyEmpresaCreated(9);
    expect(onEmpresaCreated).toHaveBeenCalledWith(9);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    registerEmpresaLifecycle({ onEmpresaCreated: async () => { throw new Error("db"); } });
    await expect(notifyEmpresaCreated(9)).resolves.toBeUndefined();
    expect(err).toHaveBeenCalledWith(expect.stringContaining("empresa=9"));
  });
});
