import { describe, it, expect, vi } from "vitest";

const calls: string[] = [];
const stops = { email: vi.fn(async () => {}), retention: vi.fn(async () => {}), estoque: vi.fn(async () => {}), convocacao: vi.fn(async () => {}) };
const fakeTransport = { send: vi.fn() };
const convocacaoArgs: unknown[] = [];
const estoqueCfg = { webhookUrl: "https://hook.example/x" as string | null, webhookSecret: undefined, intervalMs: 60_000, nivel: "CRITICO", repetirMs: 0 };
const estoqueJobArgs: { configurado: boolean; intervalMs: number }[] = [];
vi.mock("./application/captacaoConfig.ts", () => ({
  warnCaptacaoBootConfig: () => calls.push("warnCaptacaoBootConfig"),
  estoqueAlertaConfig: () => estoqueCfg,
}));
vi.mock("./application/captacaoReadiness.ts", () => ({
  checkConsentIntegrityAtBoot: async () => {
    calls.push("checkConsentIntegrityAtBoot");
  },
}));
vi.mock("./infra/emailWorker.ts", () => ({ startEmailWorker: () => (calls.push("startEmailWorker"), { stop: stops.email }) }));
vi.mock("./infra/captacaoRetention.ts", () => ({ startRetentionJob: () => (calls.push("startRetentionJob"), { stop: stops.retention }) }));
vi.mock("./infra/estoqueAlertaJob.ts", () => ({
  startEstoqueAlertaJob: (deps: { configurado: boolean }, intervalMs: number) => (
    calls.push("startEstoqueAlertaJob"), estoqueJobArgs.push({ configurado: deps.configurado, intervalMs }), { stop: stops.estoque }
  ),
}));
vi.mock("./infra/mysql/estoqueQuery.ts", () => ({ queryEstoque: async () => [] }));
vi.mock("./infra/hemovida/convocacaoWorker.ts", () => ({
  startConvocacaoWorker: (opts: unknown) => (calls.push("startConvocacaoWorker"), convocacaoArgs.push(opts), { stop: stops.convocacao }),
}));
vi.mock("../../platform/whatsapp/whatsapp.ts", () => ({ getWhatsAppTransport: () => fakeTransport }));
vi.mock("./http/routes/captacaoAdmin.ts", () => ({ default: "admin-router" }));
vi.mock("./http/routes/captacaoPublic.ts", () => ({ default: "public-router" }));

const captacao = await import("./index.ts");

describe("módulo Captação (composição)", () => {
  it("expõe os routers admin e público", () => {
    expect(captacao.routers).toEqual({ admin: "admin-router", public: "public-router" });
  });

  it("bootChecks: aviso de config e integridade do consentimento", () => {
    calls.length = 0;
    captacao.bootChecks();
    expect(calls).toEqual(["warnCaptacaoBootConfig", "checkConsentIntegrityAtBoot"]);
  });

  it("startJobs: worker de e-mail, retenção, alerta de estoque e convocação WhatsApp, nessa ordem; os handles param os quatro", async () => {
    calls.length = 0;
    const jobs = captacao.startJobs();
    expect(calls).toEqual(["startEmailWorker", "startRetentionJob", "startEstoqueAlertaJob", "startConvocacaoWorker"]);
    expect(convocacaoArgs.at(-1)).toEqual({ transport: fakeTransport });
    expect(estoqueJobArgs.at(-1)).toEqual({ configurado: true, intervalMs: 60_000 });
    await Promise.all(jobs.map((j) => j.stop()));
    expect(stops.email).toHaveBeenCalledTimes(1);
    expect(stops.retention).toHaveBeenCalledTimes(1);
    expect(stops.estoque).toHaveBeenCalledTimes(1);
    expect(stops.convocacao).toHaveBeenCalledTimes(1);
  });

  it("startJobs: sem ESTOQUE_ALERTA_WEBHOOK_URL o alerta de estoque sobe desligado (sem destinos)", async () => {
    estoqueCfg.webhookUrl = null;
    const jobs = captacao.startJobs();
    expect(estoqueJobArgs.at(-1)).toEqual({ configurado: false, intervalMs: 60_000 });
    await Promise.all(jobs.map((j) => j.stop()));
    estoqueCfg.webhookUrl = "https://hook.example/x";
  });

  it("registra o catálogo de permissões do módulo no registry da platform", async () => {
    const { listPermissions } = await import("../../platform/auth/permissionRegistry.ts");
    const { CAPTACAO_PERMISSION_DEFS } = await import("./domain/permissions.ts");
    const mine = listPermissions().filter((p) => p.module === "captacao").map((p) => p.key).sort();
    expect(mine).toEqual(CAPTACAO_PERMISSION_DEFS.map((d) => d.key).sort());
  });
});
