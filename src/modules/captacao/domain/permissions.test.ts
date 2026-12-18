import { describe, it, expect } from "vitest";
import { PERMISSION_KEY_PATTERN } from "../../../platform/auth/permissionRegistry.ts";
import { CAPTACAO_PERMISSION, CAPTACAO_PERMISSION_DEFS } from "./permissions.ts";

describe("catálogo de permissões da Captação", () => {
  it("constantes e definições descrevem exatamente as mesmas chaves, sem repetição", () => {
    const defs = CAPTACAO_PERMISSION_DEFS.map((d) => d.key).sort();
    expect(defs).toEqual(Object.values(CAPTACAO_PERMISSION).sort());
    expect(new Set(defs).size).toBe(defs.length);
  });

  it("segue a convenção; todas são captacao.* exceto o consentimento (sistema.*, só admin)", () => {
    for (const d of CAPTACAO_PERMISSION_DEFS) {
      expect(d.key).toMatch(PERMISSION_KEY_PATTERN);
      expect(d.descricao.length).toBeGreaterThan(3);
    }
    const outside = CAPTACAO_PERMISSION_DEFS.filter((d) => !d.key.startsWith("captacao.")).map((d) => d.key);
    expect(outside).toEqual(["sistema.consentimento.gerir", "sistema.notificacoes.gerir"]);
  });
});
