import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../platform/db/prisma.ts", () => ({ db: () => ({}), dbUnscoped: () => ({}) }));

afterEach(() => vi.restoreAllMocks());

describe("módulo cobranca (composição)", () => {
  it("registra as chaves no catálogo: assinatura.* da empresa e plataforma.cobranca.gerir (platformOnly)", async () => {
    await import("./index.ts");
    const { listPermissions } = await import("../../platform/auth/permissionRegistry.ts");
    const mine = listPermissions().filter((p) => p.module === "cobranca");
    expect(mine.map((p) => p.key).sort()).toEqual(["assinatura.gerir", "assinatura.ler", "plataforma.cobranca.gerir"]);
    expect(mine.filter((p) => p.platformOnly).map((p) => p.key)).toEqual(["plataforma.cobranca.gerir"]);
    expect(mine.filter((p) => p.ceilingExempt).map((p) => p.key).sort()).toEqual(["assinatura.gerir", "assinatura.ler"]);
  });

  it("COBRANCA_ENABLED desligado (padrão): nem gate nem entitlements são registrados; o hook de empresa criada sempre", async () => {
    vi.resetModules();
    delete process.env.COBRANCA_ENABLED;
    const gate = await import("../../platform/billing/accessGate.ts");
    const ent = await import("../../platform/billing/entitlements.ts");
    const life = await import("../../platform/billing/empresaLifecycle.ts");
    const before = { gate: gate.getAccessGate(), ent: ent.getEntitlementPort() };
    await import("./index.ts");
    expect(gate.getAccessGate()).toBe(before.gate);
    expect(ent.getEntitlementPort()).toBe(before.ent);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await life.notifyEmpresaCreated(1); // hook registrado (o banco simulado falha; nunca lança)
    expect(err).toHaveBeenCalled();
  });

  it("COBRANCA_ENABLED=true registra o gate e os entitlements da cobrança", async () => {
    vi.resetModules();
    process.env.COBRANCA_ENABLED = "true";
    try {
      const gate = await import("../../platform/billing/accessGate.ts");
      const ent = await import("../../platform/billing/entitlements.ts");
      const before = { gate: gate.getAccessGate(), ent: ent.getEntitlementPort() };
      await import("./index.ts");
      expect(gate.getAccessGate()).not.toBe(before.gate);
      expect(ent.getEntitlementPort()).not.toBe(before.ent);
      // banco simulado falha: o checkAccess da platform nunca nega por erro
      vi.spyOn(console, "error").mockImplementation(() => {});
      expect(await gate.checkAccess(1, "operacao")).toEqual({ allowed: true, state: null });
    } finally {
      delete process.env.COBRANCA_ENABLED;
    }
  });

  it("expõe o router montado por app.ts", async () => {
    const { routers } = await import("./index.ts");
    expect(Object.keys(routers)).toEqual(["platform", "assinatura", "webhookStripe"]);
  });

  it("bootChecks só registra a configuração (desligada por padrão) e lança com fuso inválido", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const env = { ...process.env };
    try {
      delete process.env.COBRANCA_ENABLED;
      delete process.env.BILLING_TIMEZONE;
      const { bootChecks } = await import("./index.ts");
      bootChecks();
      expect(log.mock.calls[0][0]).toContain("desligada");
      process.env.BILLING_TIMEZONE = "Marte/Olimpo";
      expect(() => bootChecks()).toThrow(/BILLING_TIMEZONE/);
    } finally {
      process.env = env;
    }
  });

  it("bootChecks ABORTA com COBRANCA_ENABLED=true sem chaves e com sk_live_ fora de produção; com chaves de teste só loga (sem segredo)", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const env = { ...process.env };
    try {
      const { bootChecks } = await import("./index.ts");
      process.env.COBRANCA_ENABLED = "true";
      delete process.env.STRIPE_SECRET_KEY;
      delete process.env.STRIPE_WEBHOOK_SECRET;
      delete process.env.BILLING_PUBLIC_BASE_URL;
      expect(() => bootChecks()).toThrow(/COBRANCA_ENABLED=true exige/);
      process.env.STRIPE_SECRET_KEY = "sk_live_0123456789abcdef";
      process.env.STRIPE_WEBHOOK_SECRET = "whsec_0123456789abcdef";
      process.env.BILLING_PUBLIC_BASE_URL = "https://sga.exemplo.com.br";
      process.env.NODE_ENV = "development";
      expect(() => bootChecks()).toThrow(/sk_live_/);
      process.env.STRIPE_SECRET_KEY = "sk_test_0123456789abcdef";
      bootChecks();
      const linha = String(log.mock.calls.at(-1)?.[0]);
      expect(linha).toContain("ligada");
      expect(linha).toContain("Stripe teste");
      expect(linha).not.toMatch(/sk_test_|whsec_/);
    } finally {
      process.env = env;
    }
  });
});
