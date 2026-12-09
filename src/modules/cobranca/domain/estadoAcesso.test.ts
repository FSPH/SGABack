import { describe, expect, it } from "vitest";
import { ESTADOS_ACESSO, isEstadoAcesso } from "./estadoAcesso.ts";

describe("estadoAcesso", () => {
  it("são os sete estados, na ordem de restrição", () => {
    expect(ESTADOS_ACESSO).toEqual(["ISENTA", "TRIAL", "ATIVA", "AVISO", "RESTRITA", "SUSPENSA", "CORTADA"]);
  });

  it("isEstadoAcesso só aceita estados conhecidos", () => {
    expect(isEstadoAcesso("SUSPENSA")).toBe(true);
    expect(isEstadoAcesso("suspensa")).toBe(false);
    expect(isEstadoAcesso(null)).toBe(false);
    expect(isEstadoAcesso(3)).toBe(false);
  });
});
