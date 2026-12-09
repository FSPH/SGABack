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
  });

  it("expõe o router montado por app.ts", async () => {
    const { routers } = await import("./index.ts");
    expect(Object.keys(routers)).toEqual(["platform"]);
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
});
