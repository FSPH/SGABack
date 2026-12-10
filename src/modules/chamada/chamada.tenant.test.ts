import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * FAIL-CLOSED sem contexto de tenant (arquivo `.tenant.test.ts`: o setup global NÃO fixa empresa padrão aqui). Todo caminho da Chamada
 * que grava/consulta fora das rotas autenticadas precisa LANÇAR TenantContextError em vez de assumir a empresa 1.
 */
const raw = vi.fn();
const prismaMock: any = new Proxy(
  { $queryRaw: raw, $queryRawUnsafe: raw, $executeRaw: raw, $transaction: async (cb: any) => cb(prismaMock) },
  { get: (t: any, p) => (p in t ? t[p] : new Proxy({}, { get: () => vi.fn(async () => null) })) },
);
vi.mock("../../platform/db/prisma.ts", () => ({
  db: () => prismaMock,
  dbUnscoped: () => ({ empresaOperadora: { findMany: async () => [{ id: 3 }] } }),
}));
vi.mock("./infra/realtime/websocket.ts", () => ({ broadcastUpdate: vi.fn(), isOperatorConnected: vi.fn() }));

const { TenantContextError, runWithTenant, runUnscoped, hasTenantContext } = await import("../../platform/tenant/tenantContext.ts");
const { SettingsService } = await import("./application/SettingsService.ts");
const { LiveDashboardService } = await import("./application/LiveDashboardService.ts");
const { SystemSettingModel } = await import("./infra/SystemSetting.ts");
const { OperatorDirectoryModel } = await import("./infra/OperatorDirectory.ts");
const { TicketModel } = await import("./infra/Ticket.ts");
const { RoomModel } = await import("./infra/Room.ts");
const { DashboardModel } = await import("./infra/Dashboard.ts");

beforeEach(() => vi.clearAllMocks());

describe("Chamada sem contexto de tenant: falha fechada (nunca cai na empresa 1)", () => {
  it("o teste realmente roda sem contexto", () => {
    expect(hasTenantContext()).toBe(false);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["SettingsService.getAll", () => SettingsService.getAll()],
    ["SettingsService.invalidate", async () => SettingsService.invalidate()],
    ["LiveDashboardService.get", () => LiveDashboardService.get(1)],
    ["SystemSettingModel.upsertMany", () => SystemSettingModel.upsertMany({ idle_timeout_s: 10 }, 1)],
    ["TicketModel.clearCustomerNames", () => TicketModel.clearCustomerNames([1])],
    ["RoomModel.claim (advisory lock por empresa)", () => RoomModel.claim(1, 2, "Ana")],
    ["RoomModel.deleteStaleOccupancies", () => RoomModel.deleteStaleOccupancies(Date.now(), 1000)],
    ["DashboardModel.getSummaryStats (raw SQL)", () => DashboardModel.getSummaryStats({})],
  ])("%s lança TenantContextError", async (_name, fn) => {
    await expect(Promise.resolve().then(fn)).rejects.toBeInstanceOf(TenantContextError);
    expect(raw).not.toHaveBeenCalled();
  });

  it("OperatorDirectoryModel.remember (melhor esforço) não grava nada sem contexto: devolve false", async () => {
    expect(await OperatorDirectoryModel.remember(1, "Ana")).toBe(false);
    expect(raw).not.toHaveBeenCalled();
  });

  it("runUnscoped também não é contexto de empresa (currentEmpresaId continua lançando)", async () => {
    await expect(runUnscoped(() => SettingsService.getAll())).rejects.toBeInstanceOf(TenantContextError);
  });

  it("com contexto a mesma chamada funciona (controle)", async () => {
    prismaMock.systemSetting = { findMany: async () => [] };
    await expect(runWithTenant(5, () => SettingsService.getAll())).resolves.toMatchObject({ default_max_operators: 1 });
  });
});
