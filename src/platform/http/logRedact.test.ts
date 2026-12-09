import { describe, expect, it } from "vitest";
import { redactSensitive } from "./logRedact.ts";

describe("redactSensitive: ?busca=", () => {
  it("redige o termo de busca (nome/e-mail digitado) em qualquer rota, preservando o resto da query", () => {
    expect(redactSensitive("GET /api/admin/usuarios?busca=ana%40acme.com&page=2 200")).toBe("GET /api/admin/usuarios?busca=[redacted]&page=2 200");
    expect(redactSensitive("GET /api/admin/usuarios?page=1&busca=joao 200")).toBe("GET /api/admin/usuarios?page=1&busca=[redacted] 200");
  });

  it("não mexe em linhas sem busca", () => {
    expect(redactSensitive("GET /api/admin/usuarios?page=1 200")).toBe("GET /api/admin/usuarios?page=1 200");
  });
});
