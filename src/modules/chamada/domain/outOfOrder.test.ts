import { describe, it, expect } from "vitest";
import { outOfOrderLabel } from "./outOfOrder.ts";

describe("outOfOrderLabel", () => {
  it("devolve o rótulo prefixado para códigos catalogados", () => {
    expect(outOfOrderLabel("retorno_exame")).toBe("Fora da ordem: Retorno de exame ou documento");
    expect(outOfOrderLabel("coordenacao")).toBe("Fora da ordem: Orientação da coordenação");
  });
  it.each([undefined, null, "", "toString", "__proto__", 3, {}])("rejeita %j", (v) => {
    expect(outOfOrderLabel(v)).toBeNull();
  });
});
