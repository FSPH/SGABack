import { describe, expect, it } from "vitest";
import { CONVOCACAO_AUTO_DEFAULTS, ConvocacaoAutoInputSchema, changedConvocacaoAutoFields } from "./convocacaoAutomatica.ts";

describe("ConvocacaoAutoInputSchema", () => {
  it("padrão: desligada, DDD 79", () => {
    expect(CONVOCACAO_AUTO_DEFAULTS).toEqual({ enabled: false, dddPrioritario: "79" });
  });
  it.each(["79", "11", "99", ""])("aceita o DDD %j", (ddd) => {
    expect(ConvocacaoAutoInputSchema.safeParse({ enabled: true, dddPrioritario: ddd }).success).toBe(true);
  });
  it.each(["7", "790", "07", "10", "ab", " 79", "7 9", "00"])("recusa o DDD %j", (ddd) => {
    expect(ConvocacaoAutoInputSchema.safeParse({ enabled: true, dddPrioritario: ddd }).success).toBe(false);
  });
  it("estrito: campo extra, tipo errado ou campo ausente são recusados", () => {
    expect(ConvocacaoAutoInputSchema.safeParse({ enabled: true, dddPrioritario: "79", extra: 1 }).success).toBe(false);
    expect(ConvocacaoAutoInputSchema.safeParse({ enabled: "sim", dddPrioritario: "79" }).success).toBe(false);
    expect(ConvocacaoAutoInputSchema.safeParse({ enabled: true }).success).toBe(false);
  });
  it("changedConvocacaoAutoFields devolve só os NOMES dos campos que mudaram", () => {
    expect(changedConvocacaoAutoFields({ enabled: false, dddPrioritario: "79" }, { enabled: true, dddPrioritario: "79" })).toEqual(["enabled"]);
    expect(changedConvocacaoAutoFields({ enabled: true, dddPrioritario: "79" }, { enabled: true, dddPrioritario: "" })).toEqual(["dddPrioritario"]);
    expect(changedConvocacaoAutoFields({ enabled: true, dddPrioritario: "79" }, { enabled: true, dddPrioritario: "79" })).toEqual([]);
  });
});
