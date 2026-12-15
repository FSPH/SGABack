import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const model = vi.hoisted(() => ({ tickets: vi.fn(), services: vi.fn(), rooms: vi.fn() }));
vi.mock("../infra/LiveDashboardModel.ts", () => ({ LiveDashboardModel: model }));
vi.mock("./AnalyticsTargetsService.ts", () => ({ AnalyticsTargetsService: { load: vi.fn(async () => ({ defaultWaitMinutes: null, overrides: [], timezone: "UTC" })) } }));

const { LiveDashboardService, clearLiveCache, LIVE_CACHE_TTL_MS } = await import("./LiveDashboardService.ts");

beforeEach(() => {
  clearLiveCache();
  vi.useFakeTimers();
  model.tickets.mockReset().mockResolvedValue([]);
  model.services.mockReset().mockResolvedValue([]);
  model.rooms.mockReset().mockResolvedValue([]);
});
afterEach(() => vi.useRealTimers());

describe("LiveDashboardService.get", () => {
  it("chamadas simultâneas e dentro do TTL compartilham uma única consulta; depois do TTL consulta de novo", async () => {
    await Promise.all([LiveDashboardService.get(1), LiveDashboardService.get(1)]);
    await LiveDashboardService.get(1);
    expect(model.tickets).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(LIVE_CACHE_TTL_MS + 1);
    await LiveDashboardService.get(1);
    expect(model.tickets).toHaveBeenCalledTimes(2);
  });

  it("cache é por unidade (todas e cada unidade separadas)", async () => {
    await LiveDashboardService.get();
    await LiveDashboardService.get(2);
    expect(model.tickets).toHaveBeenCalledTimes(2);
  });

  it("cache também é por serviço (todos e cada serviço separados)", async () => {
    await LiveDashboardService.get(2);
    await LiveDashboardService.get(2, 10);
    await LiveDashboardService.get(2, 10);
    await LiveDashboardService.get(2, 11);
    expect(model.tickets).toHaveBeenCalledTimes(3);
  });

  it("com serviceId consulta só as senhas do serviço e mantém apenas a etapa e as salas dele", async () => {
    model.services.mockResolvedValue([{ id: 10, name: "Triagem", slaMinutes: null }, { id: 11, name: "Coleta", slaMinutes: null }]);
    model.rooms.mockResolvedValue([
      { id: 1, name: "Sala 1", serviceIds: [10], operatorName: null, hasOperator: false },
      { id: 2, name: "Sala 2", serviceIds: [11], operatorName: null, hasOperator: false },
    ]);
    const body = await LiveDashboardService.get(2, 10);
    expect(model.tickets).toHaveBeenCalledWith(expect.any(Date), 2, 10);
    expect(body.stages.map((s) => s.name)).toEqual(["Triagem"]);
    expect(body.rooms.map((r) => r.name)).toEqual(["Sala 1"]);
    clearLiveCache();
    const all = await LiveDashboardService.get(2);
    expect(all.stages).toHaveLength(2);
    expect(all.rooms).toHaveLength(2);
  });

  it("falha não fica em cache", async () => {
    model.tickets.mockRejectedValueOnce(new Error("db"));
    await expect(LiveDashboardService.get(5)).rejects.toThrow("db");
    await LiveDashboardService.get(5);
    expect(model.tickets).toHaveBeenCalledTimes(2);
  });
});

describe("LiveDashboardService: cache por empresa", () => {
  it("a mesma unidade em empresas diferentes não compartilha cache (nenhum dado de A serve B)", async () => {
    const { runWithTenant } = await import("../../../platform/tenant/tenantContext.ts");
    await runWithTenant(1, () => LiveDashboardService.get(1));
    await runWithTenant(2, () => LiveDashboardService.get(1));
    expect(model.tickets).toHaveBeenCalledTimes(2);
    await runWithTenant(1, () => LiveDashboardService.get(1));
    await runWithTenant(2, () => LiveDashboardService.get(1));
    expect(model.tickets).toHaveBeenCalledTimes(2);
  });
});
