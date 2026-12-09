import { describe, it, expect, vi } from "vitest";

const calls: string[] = [];
const stops = { email: vi.fn(async () => {}), retention: vi.fn(async () => {}) };
vi.mock("./application/captacaoConfig.ts", () => ({ warnCaptacaoBootConfig: () => calls.push("warnCaptacaoBootConfig") }));
vi.mock("./application/captacaoReadiness.ts", () => ({
  checkConsentIntegrityAtBoot: async () => {
    calls.push("checkConsentIntegrityAtBoot");
  },
}));
vi.mock("./infra/emailWorker.ts", () => ({ startEmailWorker: () => (calls.push("startEmailWorker"), { stop: stops.email }) }));
vi.mock("./infra/captacaoRetention.ts", () => ({ startRetentionJob: () => (calls.push("startRetentionJob"), { stop: stops.retention }) }));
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

  it("startJobs: worker de e-mail e retenção, nessa ordem; os handles param os dois", async () => {
    calls.length = 0;
    const jobs = captacao.startJobs();
    expect(calls).toEqual(["startEmailWorker", "startRetentionJob"]);
    await Promise.all(jobs.map((j) => j.stop()));
    expect(stops.email).toHaveBeenCalledTimes(1);
    expect(stops.retention).toHaveBeenCalledTimes(1);
  });

  it("registra o catálogo de permissões do módulo no registry da platform", async () => {
    const { listPermissions } = await import("../../platform/auth/permissionRegistry.ts");
    const { CAPTACAO_PERMISSION_DEFS } = await import("./domain/permissions.ts");
    const mine = listPermissions().filter((p) => p.module === "captacao").map((p) => p.key).sort();
    expect(mine).toEqual(CAPTACAO_PERMISSION_DEFS.map((d) => d.key).sort());
  });
});
