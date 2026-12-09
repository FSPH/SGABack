import { describe, it, expect, beforeEach } from "vitest";
import { clearPermissionRegistry, listPermissions, registerPermissions } from "./permissionRegistry.ts";

describe("permissionRegistry", () => {
  beforeEach(() => clearPermissionRegistry());

  it("registra e lista com o módulo de origem", () => {
    registerPermissions("a", [{ key: "app.acessar", descricao: "x" }, { key: "plataforma.empresas.gerir", descricao: "y", platformOnly: true }]);
    expect(listPermissions()).toEqual([
      { key: "app.acessar", descricao: "x", module: "a" },
      { key: "plataforma.empresas.gerir", descricao: "y", platformOnly: true, module: "a" },
    ]);
  });

  it("é idempotente para o mesmo módulo (atualiza a descrição)", () => {
    registerPermissions("a", [{ key: "app.acessar", descricao: "x" }]);
    registerPermissions("a", [{ key: "app.acessar", descricao: "novo" }]);
    expect(listPermissions()).toHaveLength(1);
    expect(listPermissions()[0].descricao).toBe("novo");
  });

  it("chave repetida em outro módulo lança e não registra parcialmente", () => {
    registerPermissions("a", [{ key: "app.acessar", descricao: "x" }]);
    expect(() => registerPermissions("b", [{ key: "outro.ler", descricao: "z" }, { key: "app.acessar", descricao: "x" }])).toThrow(/já registrada/);
    expect(listPermissions().map((p) => p.key)).toEqual(["app.acessar"]);
  });

  it.each(["App.acessar", "semponto", "a.b.c.d.e", "a..b", "a.b-c", "a.1"])("rejeita chave fora da convenção: %s", (key) => {
    expect(() => registerPermissions("a", [{ key, descricao: "x" }])).toThrow(/inválida/);
  });
});
