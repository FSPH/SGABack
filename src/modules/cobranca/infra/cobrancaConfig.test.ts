import { describe, expect, it } from "vitest";
import { assertCobrancaConfig, CobrancaConfigError, DEFAULT_BILLING_TIMEZONE, livemodeDaChave, readCobrancaConfig } from "./cobrancaConfig.ts";

describe("readCobrancaConfig", () => {
  it("desligada por padrão e fuso padrão de São Paulo", () => {
    const vazio = { enabled: false, timezone: DEFAULT_BILLING_TIMEZONE, stripeSecretKey: null, stripeWebhookSecret: null, publicBaseUrl: null, livemode: null };
    expect(readCobrancaConfig({})).toEqual(vazio);
    expect(readCobrancaConfig({ COBRANCA_ENABLED: "", BILLING_TIMEZONE: "  ", STRIPE_SECRET_KEY: "  " })).toEqual({ ...vazio, timezone: "America/Sao_Paulo" });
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

const TESTE = { STRIPE_SECRET_KEY: "sk_test_0123456789abcdef", STRIPE_WEBHOOK_SECRET: "whsec_0123456789abcdef", BILLING_PUBLIC_BASE_URL: "https://sga.exemplo.com.br/" };

describe("livemode deriva do prefixo da chave", () => {
  it("sk_test/rk_test = teste; sk_live/rk_live = produção; sem chave = null", () => {
    expect(livemodeDaChave("sk_test_abc")).toBe(false);
    expect(livemodeDaChave("rk_test_abc")).toBe(false);
    expect(livemodeDaChave("sk_live_abc")).toBe(true);
    expect(livemodeDaChave("rk_live_abc")).toBe(true);
    expect(livemodeDaChave(null)).toBeNull();
    expect(readCobrancaConfig(TESTE)).toMatchObject({ livemode: false, publicBaseUrl: "https://sga.exemplo.com.br" });
  });
});

describe("assertCobrancaConfig (boot)", () => {
  it("desligada e sem nada: passa", () => {
    expect(assertCobrancaConfig({}).enabled).toBe(false);
  });

  it("COBRANCA_ENABLED=true sem as chaves => aborta e diz quais faltam (sem imprimir valores)", () => {
    expect(() => assertCobrancaConfig({ COBRANCA_ENABLED: "true" })).toThrow(/STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, BILLING_PUBLIC_BASE_URL/);
    expect(() => assertCobrancaConfig({ COBRANCA_ENABLED: "true", ...TESTE, STRIPE_WEBHOOK_SECRET: "" })).toThrow(/exige STRIPE_WEBHOOK_SECRET$/);
    expect(() => assertCobrancaConfig({ COBRANCA_ENABLED: "true", ...TESTE, BILLING_PUBLIC_BASE_URL: "" })).toThrow(/exige BILLING_PUBLIC_BASE_URL$/);
    expect(() => assertCobrancaConfig({ COBRANCA_ENABLED: "true", ...TESTE, STRIPE_SECRET_KEY: "" })).toThrow(/exige STRIPE_SECRET_KEY$/);
    expect(() => assertCobrancaConfig({ COBRANCA_ENABLED: "true" })).toThrow(CobrancaConfigError);
  });

  it("ligada com tudo (chave de teste): passa em qualquer NODE_ENV", () => {
    expect(assertCobrancaConfig({ COBRANCA_ENABLED: "true", ...TESTE, NODE_ENV: "production" })).toMatchObject({ enabled: true, livemode: false });
    expect(assertCobrancaConfig({ COBRANCA_ENABLED: "true", ...TESTE, NODE_ENV: "development" }).enabled).toBe(true);
  });

  it("sk_live_ fora de NODE_ENV=production aborta (mesmo desligada); em produção passa", () => {
    const live = { ...TESTE, STRIPE_SECRET_KEY: "sk_live_0123456789abcdef" };
    for (const NODE_ENV of [undefined, "development", "test", "staging"]) {
      expect(() => assertCobrancaConfig({ ...live, NODE_ENV }), String(NODE_ENV)).toThrow(/sk_live_.*NODE_ENV=production/);
      expect(() => assertCobrancaConfig({ ...live, COBRANCA_ENABLED: "true", NODE_ENV }), String(NODE_ENV)).toThrow(/NODE_ENV=production/);
    }
    expect(assertCobrancaConfig({ ...live, COBRANCA_ENABLED: "true", NODE_ENV: "production" })).toMatchObject({ livemode: true });
    expect(() => assertCobrancaConfig({ ...live, STRIPE_SECRET_KEY: "rk_live_0123456789abcdef" })).toThrow(/NODE_ENV=production/);
  });

  it("formatos inválidos abortam sem ecoar o valor", () => {
    const erro = (env: Record<string, string>) => {
      try {
        assertCobrancaConfig(env);
      } catch (e) {
        return (e as Error).message;
      }
      return "";
    };
    expect(erro({ STRIPE_SECRET_KEY: "pk_test_0123456789" })).toMatch(/STRIPE_SECRET_KEY inválida/);
    expect(erro({ STRIPE_SECRET_KEY: "qualquercoisa" })).not.toContain("qualquercoisa");
    expect(erro({ STRIPE_WEBHOOK_SECRET: "whsec_" })).toMatch(/STRIPE_WEBHOOK_SECRET inválido/);
    expect(erro({ STRIPE_WEBHOOK_SECRET: "sk_test_0123456789abcdef" })).toMatch(/STRIPE_WEBHOOK_SECRET inválido/);
    expect(erro({ BILLING_PUBLIC_BASE_URL: "sga sem esquema" })).toMatch(/BILLING_PUBLIC_BASE_URL inválida/);
    expect(erro({ BILLING_PUBLIC_BASE_URL: "http://sga.exemplo.com.br", NODE_ENV: "production" })).toMatch(/https/);
    expect(erro({ BILLING_PUBLIC_BASE_URL: "ftp://sga.exemplo.com.br" })).toMatch(/https/);
    expect(erro({ BILLING_PUBLIC_BASE_URL: "http://localhost:5173" })).toBe("");
  });
});
