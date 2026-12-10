import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAuthProviders, registerAuthProvider } from "../../../platform/auth/authPort.ts";
import { barramentoProvider } from "../../../platform/auth/providers/barramentoProvider.ts";
import { registerEntitlementPort, resetEntitlementPort, type Entitlements } from "../../../platform/billing/entitlements.ts";
import { Browser, createTestApp } from "../../../test/identidadeApp.ts";
import { createHarness, seedEmpresa, seedUsuario, type Harness } from "../../../test/identidadeFakes.ts";

const envBackup = { ...process.env };
let h: Harness;
let b: Browser;
let current: Entitlements;
let calls: number;

beforeEach(async () => {
  process.env.AUTH_MODE = "local";
  process.env.CORS_ORIGINS = "http://app.test";
  vi.spyOn(console, "warn").mockImplementation(() => {});
  h = createHarness({ registerProvider: true });
  b = new Browser(createTestApp(h));
  const e = await seedEmpresa(h, "acme");
  await seedUsuario(h, e.id, "ana@acme.com", { grants: ["app.acessar", "analytics.ler", "usuarios.ler"] });
  current = { all: true, version: 1, keys: new Set() };
  calls = 0;
  registerEntitlementPort({ forEmpresa: async () => (calls++, current) });
});

afterEach(() => {
  resetEntitlementPort();
  process.env = { ...envBackup };
  clearAuthProviders();
  registerAuthProvider(barramentoProvider);
  vi.restoreAllMocks();
});

const me = async () => ((await (await b.get("/api/auth/me")).json()) as any).permissoes as string[];

describe("permissões efetivas ∩ módulos contratados", () => {
  it("login e /me refletem o corte; Núcleo (chaves em keys) permanece", async () => {
    current = { all: false, version: 2, keys: new Set(["app.acessar", "usuarios.ler"]) };
    const login = await b.login("acme", "ana@acme.com", "senha-correta-123");
    expect(((await login.json()) as any).permissoes).toEqual(["app.acessar", "usuarios.ler"]);
    expect(await me()).toEqual(["app.acessar", "usuarios.ler"]);
  });

  it("a versão dos entitlements entra na chave do cache de permissões: mudou a versão, recalcula; mesma versão, reaproveita", async () => {
    await b.login("acme", "ana@acme.com", "senha-correta-123");
    const rota = () => b.get("/api/negocio");
    expect((await rota()).status).toBe(200);
    // contrato cortado SEM nova versão: o cache (mesma chave) ainda vale
    current = { all: false, version: 1, keys: new Set(["usuarios.ler"]) };
    expect((await rota()).status).toBe(200);
    // nova versão: nova chave, recalcula com o corte => app.acessar sumiu
    current = { all: false, version: 2, keys: new Set(["usuarios.ler"]) };
    expect((await rota()).status).toBe(403);
    // contrato restabelecido
    current = { all: true, version: 3, keys: new Set() };
    expect((await rota()).status).toBe(200);
    expect(calls).toBeGreaterThan(0);
  });
});
