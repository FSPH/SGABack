import { describe, expect, it } from "vitest";
import { DEFAULT_BILLING_TIMEZONE, readCobrancaConfig } from "./cobrancaConfig.ts";

describe("readCobrancaConfig", () => {
  it("desligada por padrão e fuso padrão de São Paulo", () => {
    expect(readCobrancaConfig({})).toEqual({ enabled: false, timezone: DEFAULT_BILLING_TIMEZONE });
    expect(readCobrancaConfig({ COBRANCA_ENABLED: "", BILLING_TIMEZONE: "  " })).toEqual({ enabled: false, timezone: "America/Sao_Paulo" });
  });

  it("só 'true' (sem diferenciar caixa) liga", () => {
    expect(readCobrancaConfig({ COBRANCA_ENABLED: "TRUE" }).enabled).toBe(true);
    expect(readCobrancaConfig({ COBRANCA_ENABLED: "1" }).enabled).toBe(false);
    expect(readCobrancaConfig({ COBRANCA_ENABLED: "false" }).enabled).toBe(false);
  });

  it("fuso IANA válido é aceito; inválido lança", () => {
    expect(readCobrancaConfig({ BILLING_TIMEZONE: "UTC" }).timezone).toBe("UTC");
    expect(() => readCobrancaConfig({ BILLING_TIMEZONE: "Marte/Olimpo" })).toThrow(/BILLING_TIMEZONE/);
  });
});
