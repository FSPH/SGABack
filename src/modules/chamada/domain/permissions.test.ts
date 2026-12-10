import { describe, it, expect } from "vitest";
import { PERMISSION_KEY_PATTERN } from "../../../platform/auth/permissionRegistry.ts";
import { CHAMADA_PERMISSION, CHAMADA_PERMISSION_DEFS } from "./permissions.ts";

describe("catálogo de permissões da Chamada", () => {
  it("constantes e definições descrevem exatamente as mesmas chaves, sem repetição", () => {
    const defs = CHAMADA_PERMISSION_DEFS.map((d) => d.key).sort();
    expect(defs).toEqual(Object.values(CHAMADA_PERMISSION).sort());
    expect(new Set(defs).size).toBe(defs.length);
  });

  it("segue a convenção modulo.recurso.acao e tem descrição", () => {
    for (const d of CHAMADA_PERMISSION_DEFS) {
      expect(d.key).toMatch(PERMISSION_KEY_PATTERN);
      expect(d.descricao.length).toBeGreaterThan(3);
      expect(d.platformOnly).toBeUndefined();
    }
  });

  it("cobre as chaves do catálogo decidido", () => {
    for (const k of ["app.acessar", "chamada.operar", "chamada.recepcao", "chamada.fila.ler", "admin.referencias.ler", "cadastros.salas.liberar",
      "acompanhamento.historico.ler", "analytics.metas.gerir", "dispositivos.paineis.escrever", "sistema.configuracoes.escrever"]) {
      expect(Object.values(CHAMADA_PERMISSION)).toContain(k);
    }
  });
});
