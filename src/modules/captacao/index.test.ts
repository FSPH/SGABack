import { describe, it, expect, vi } from "vitest";

const calls: string[] = [];
const stops = { email: vi.fn(async () => {}), notificacao: vi.fn(async () => {}), notificacaoWa: vi.fn(async () => {}), retention: vi.fn(async () => {}), estoque: vi.fn(async () => {}), convocacao: vi.fn(async () => {}), doadoresSync: vi.fn(async () => {}) };
const fakeTransport = { send: vi.fn() };
const whatsapp = { enabled: false };
const convocacaoArgs: unknown[] = [];
const estoqueCfg = { webhookUrl: "https://hook.example/x" as string | null, webhookSecret: undefined, intervalMs: 60_000, nivel: "CRITICO", repetirMs: 0, empresaId: 3 };
const estoqueJobArgs: { configurado: boolean; intervalMs: number }[] = [];
const estoqueJobDeps: { verificar: () => Promise<unknown> }[] = [];
const estoqueLeituras: { empresaId: number; force: boolean; tenant: number }[] = [];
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
vi.mock("./infra/notificacaoInternaWorker.ts", () => ({ startNotificacaoInternaWorker: () => (calls.push("startNotificacaoInternaWorker"), { stop: stops.notificacao }) }));
vi.mock("./infra/notificacaoWhatsappWorker.ts", () => ({ startNotificacaoWhatsappWorker: () => (calls.push("startNotificacaoWhatsappWorker"), { stop: stops.notificacaoWa }) }));
vi.mock("./infra/captacaoRetention.ts", () => ({ startRetentionJob: () => (calls.push("startRetentionJob"), { stop: stops.retention }) }));
vi.mock("./infra/estoqueAlertaJob.ts", () => ({
  startEstoqueAlertaJob: (deps: { configurado: boolean; verificar: () => Promise<unknown> }, intervalMs: number) => (
    calls.push("startEstoqueAlertaJob"), estoqueJobArgs.push({ configurado: deps.configurado, intervalMs }), estoqueJobDeps.push(deps), { stop: stops.estoque }
  ),
}));
vi.mock("./infra/hemovida/estoqueQuery.ts", async () => {
  const { currentEmpresaId } = await import("../../platform/tenant/tenantContext.ts");
  return {
    queryEstoque: async (empresaId: number, force: boolean) => (estoqueLeituras.push({ empresaId, force, tenant: currentEmpresaId() }), []),
  };
});
vi.mock("./infra/hemovida/convocacaoWorker.ts", () => ({
  startConvocacaoWorker: (opts: unknown) => (calls.push("startConvocacaoWorker"), convocacaoArgs.push(opts), { stop: stops.convocacao }),
}));
const syncJobArgs: unknown[] = [];
vi.mock("./infra/hemovida/doadoresSyncJob.ts", () => ({
  startDoadoresSyncJob: (deps: unknown, opts: unknown) => (calls.push("startDoadoresSyncJob"), syncJobArgs.push({ deps, opts }), { stop: stops.doadoresSync }),
}));
vi.mock("./infra/hemovida/hemovidaDoadoresCompose.ts", () => ({
  doadoresSyncJobDeps: () => "sync-deps",
  syncIntervaloMs: () => 900_000,
  // convocacaoReal (gatilho automático do alerta de estoque) compõe o convocar com os readers do espelho.
  convocaveisReader: { listar: async () => [] },
  frescorEspelho: { frescor: async () => ({ bloqueio: null }) },
  dddPrioritarioEmpresa: async () => "",
  parametrosFilaEmpresa: async () => ({ dddPrioritario: "", ordem: { frequencia: true, recencia: true }, cooldownDias: null }),
}));
vi.mock("../../platform/whatsapp/whatsapp.ts", () => ({ getWhatsAppTransport: () => fakeTransport, isWhatsAppEnabled: () => whatsapp.enabled }));
vi.mock("./http/routes/captacaoAdmin.ts", () => ({ default: "admin-router" }));
vi.mock("./http/routes/captacaoPublic.ts", () => ({ default: "public-router" }));
vi.mock("./http/routes/whatsappWebhook.ts", () => ({ default: "webhook-whatsapp-router" }));

const captacao = await import("./index.ts");

describe("módulo Captação (composição)", () => {
  it("expõe os routers admin, público e o webhook de respostas do WhatsApp", () => {
    expect(captacao.routers).toEqual({ admin: "admin-router", public: "public-router", webhookWhatsapp: "webhook-whatsapp-router" });
  });

  it("bootChecks: aviso de config e integridade do consentimento", () => {
    calls.length = 0;
    captacao.bootChecks();
    expect(calls).toEqual(["warnCaptacaoBootConfig", "checkConsentIntegrityAtBoot"]);
  });

  it("startJobs: worker de e-mail, avisos internos por e-mail e WhatsApp, retenção, alerta de estoque, convocação WhatsApp e sync do espelho de doadores, nessa ordem; os handles param os sete", async () => {
    calls.length = 0;
    const jobs = captacao.startJobs();
    expect(calls).toEqual(["startEmailWorker", "startNotificacaoInternaWorker", "startNotificacaoWhatsappWorker", "startRetentionJob", "startEstoqueAlertaJob", "startConvocacaoWorker", "startDoadoresSyncJob"]);
    expect(convocacaoArgs.at(-1)).toEqual({ transport: fakeTransport });
    expect(syncJobArgs.at(-1)).toEqual({ deps: "sync-deps", opts: { intervalMs: 900_000 } });
    expect(estoqueJobArgs.at(-1)).toEqual({ configurado: true, intervalMs: 60_000 });
    await Promise.all(jobs.map((j) => j.stop()));
    expect(stops.email).toHaveBeenCalledTimes(1);
    expect(stops.notificacao).toHaveBeenCalledTimes(1);
    expect(stops.notificacaoWa).toHaveBeenCalledTimes(1);
    expect(stops.retention).toHaveBeenCalledTimes(1);
    expect(stops.estoque).toHaveBeenCalledTimes(1);
    expect(stops.convocacao).toHaveBeenCalledTimes(1);
    expect(stops.doadoresSync).toHaveBeenCalledTimes(1);
  });

  it("startJobs: sem ESTOQUE_ALERTA_WEBHOOK_URL o alerta de estoque sobe desligado (sem destinos)", async () => {
    estoqueCfg.webhookUrl = null;
    const jobs = captacao.startJobs();
    expect(estoqueJobArgs.at(-1)).toEqual({ configurado: false, intervalMs: 60_000 });
    await Promise.all(jobs.map((j) => j.stop()));
    estoqueCfg.webhookUrl = "https://hook.example/x";
  });

  it("startJobs: sem webhook, a Evolution configurada basta para o alerta de estoque subir (destino WhatsApp)", async () => {
    estoqueCfg.webhookUrl = null;
    whatsapp.enabled = true;
    const jobs = captacao.startJobs();
    expect(estoqueJobArgs.at(-1)).toEqual({ configurado: true, intervalMs: 60_000 });
    await Promise.all(jobs.map((j) => j.stop()));
    whatsapp.enabled = false;
    estoqueCfg.webhookUrl = "https://hook.example/x";
  });

  it("alerta de estoque: lê as faixas da empresa gestora (ESTOQUE_ALERTA_EMPRESA_ID), sem cache e dentro do tenant dela", async () => {
    const jobs = captacao.startJobs();
    estoqueLeituras.length = 0;
    await estoqueJobDeps.at(-1)!.verificar();
    expect(estoqueLeituras).toEqual([{ empresaId: 3, force: true, tenant: 3 }]);
    await Promise.all(jobs.map((j) => j.stop()));
  });

  it("startJobs: sem ESTOQUE_ALERTA_EMPRESA_ID o alerta de estoque não sobe (aviso) e os demais jobs sim", async () => {
    estoqueCfg.empresaId = 0;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    calls.length = 0;
    const jobs = captacao.startJobs();
    expect(calls).toEqual(["startEmailWorker", "startNotificacaoInternaWorker", "startNotificacaoWhatsappWorker", "startRetentionJob", "startConvocacaoWorker", "startDoadoresSyncJob"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("ESTOQUE_ALERTA_EMPRESA_ID"));
    expect(jobs).toHaveLength(7);
    await Promise.all(jobs.map((j) => j.stop()));
    warn.mockRestore();
    estoqueCfg.empresaId = 3;
  });

  it("convocação automática de doadores: só entra com Evolution (a chave da empresa é lida do banco na hora do alerta; sem Evolution o alerta sem webhook fica desligado)", async () => {
    estoqueCfg.webhookUrl = null;
    whatsapp.enabled = true;
    estoqueJobArgs.length = 0;
    let jobs = captacao.startJobs();
    expect(estoqueJobArgs.at(-1)!.configurado).toBe(true); // WhatsApp interno
    await Promise.all(jobs.map((j) => j.stop()));
    whatsapp.enabled = false;
    jobs = captacao.startJobs();
    expect(estoqueJobArgs.at(-1)!.configurado).toBe(false);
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
