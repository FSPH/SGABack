import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const findAll = vi.fn();
const upsertMany = vi.fn();
vi.mock("../infra/SystemSetting.ts", () => ({ SystemSettingModel: { findAll, upsertMany } }));

const { SettingsService, SettingsValidationError, HEARTBEAT_INTERVAL_S, getDefaults } = await import("./SettingsService.ts");

const fieldsOf = async (body: unknown) => {
  try {
    await SettingsService.validatePatch(body);
    return null;
  } catch (e) {
    expect(e).toBeInstanceOf(SettingsValidationError);
    return (e as any).fields as Record<string, string>;
  }
};

beforeEach(() => {
  vi.resetAllMocks();
  findAll.mockResolvedValue([]);
  upsertMany.mockResolvedValue([]);
  SettingsService.invalidate();
});

afterEach(() => {
  delete process.env.ROOM_OCCUPANCY_TIMEOUT_MS;
  vi.useRealTimers();
});

describe("SettingsService.getAll", () => {
  it("retorna os defaults sem linhas no banco", async () => {
    const s = await SettingsService.getAll();
    expect(s).toEqual({
      default_max_operators: 1,
      occupancy_timeout_s: 90,
      idle_timeout_s: 600,
      idle_warning_s: 60,
      heartbeat_interval_s: HEARTBEAT_INTERVAL_S,
      updated_at: null,
    });
    expect(HEARTBEAT_INTERVAL_S).toBe(15);
  });

  it("usa ROOM_OCCUPANCY_TIMEOUT_MS como fallback do timeout", () => {
    process.env.ROOM_OCCUPANCY_TIMEOUT_MS = "120000";
    expect(getDefaults().occupancy_timeout_s).toBe(120);
    process.env.ROOM_OCCUPANCY_TIMEOUT_MS = "lixo";
    expect(getDefaults().occupancy_timeout_s).toBe(90);
  });

  it("mescla as linhas do banco sobre os defaults e ignora chaves/valores inválidos", async () => {
    const d1 = new Date("2026-01-01T00:00:00Z");
    const d2 = new Date("2026-02-01T00:00:00Z");
    findAll.mockResolvedValue([
      { key: "default_max_operators", value: 3, updatedAt: d1 },
      { key: "idle_timeout_s", value: "x", updatedAt: d2 },
      { key: "outra", value: 5, updatedAt: d1 },
    ]);
    const s = await SettingsService.getAll();
    expect(s.default_max_operators).toBe(3);
    expect(s.idle_timeout_s).toBe(600);
    expect(s.updated_at).toBe(d2.toISOString());
  });

  it("cacheia por 5s e invalida no update", async () => {
    vi.useFakeTimers();
    await SettingsService.getAll();
    await SettingsService.getAll();
    expect(findAll).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5_001);
    await SettingsService.getAll();
    expect(findAll).toHaveBeenCalledTimes(2);
    SettingsService.invalidate();
    await SettingsService.getAll();
    expect(findAll).toHaveBeenCalledTimes(3);
  });

  it("getOccupancyTimeoutMs e resolveMaxOperators", async () => {
    expect(await SettingsService.getOccupancyTimeoutMs()).toBe(90_000);
    expect(await SettingsService.resolveMaxOperators({ maxOperators: 4 })).toBe(4);
    expect(await SettingsService.resolveMaxOperators({ maxOperators: null })).toBe(1);
  });
});

describe("SettingsService.validatePatch", () => {
  it("aceita patch parcial válido", async () => {
    expect(await SettingsService.validatePatch({ default_max_operators: 2 })).toEqual({ default_max_operators: 2 });
    expect(await SettingsService.validatePatch({})).toEqual({});
  });

  it("rejeita corpo que não é objeto", async () => {
    expect(await fieldsOf(null)).toHaveProperty("body");
    expect(await fieldsOf([1])).toHaveProperty("body");
  });

  it("valida limites por campo", async () => {
    expect(await fieldsOf({ default_max_operators: 0 })).toHaveProperty("default_max_operators");
    expect(await fieldsOf({ default_max_operators: 51 })).toHaveProperty("default_max_operators");
    expect(await fieldsOf({ default_max_operators: 1.5 })).toHaveProperty("default_max_operators");
    expect(await fieldsOf({ default_max_operators: "2" })).toHaveProperty("default_max_operators");
    expect(await fieldsOf({ occupancy_timeout_s: 29 })).toHaveProperty("occupancy_timeout_s");
    expect(await fieldsOf({ occupancy_timeout_s: 601 })).toHaveProperty("occupancy_timeout_s");
    expect(await fieldsOf({ idle_timeout_s: 30 })).toHaveProperty("idle_timeout_s");
    expect(await fieldsOf({ idle_timeout_s: 86401 })).toHaveProperty("idle_timeout_s");
    expect(await fieldsOf({ idle_warning_s: -1 })).toHaveProperty("idle_warning_s");
    // teto também com a ociosidade desabilitada (idle_timeout_s = 0)
    expect(await fieldsOf({ idle_timeout_s: 0, idle_warning_s: 86401 })).toHaveProperty("idle_warning_s");
  });

  it("idle_timeout_s aceita 0 (desabilita) mesmo com aviso atual maior que metade", async () => {
    expect(await SettingsService.validatePatch({ idle_timeout_s: 0 })).toEqual({ idle_timeout_s: 0 });
  });

  it("occupancy_timeout_s >= 3x heartbeat (45s)", async () => {
    expect(await fieldsOf({ occupancy_timeout_s: 44 })).toHaveProperty("occupancy_timeout_s");
    expect(await SettingsService.validatePatch({ occupancy_timeout_s: 45 })).toEqual({ occupancy_timeout_s: 45 });
  });

  it("idle_warning_s <= idle_timeout_s/2 (usando o valor mesclado)", async () => {
    expect(await fieldsOf({ idle_warning_s: 301 })).toHaveProperty("idle_warning_s"); // idle atual 600
    expect(await SettingsService.validatePatch({ idle_warning_s: 300 })).toEqual({ idle_warning_s: 300 });
    expect(await fieldsOf({ idle_timeout_s: 100 })).toHaveProperty("idle_warning_s"); // aviso atual 60 > 50
  });
});

describe("SettingsService.update", () => {
  it("grava só o patch, invalida o cache e sinaliza mudança do padrão global", async () => {
    findAll
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ key: "default_max_operators", value: 2, updatedAt: new Date() }]);

    const r = await SettingsService.update({ default_max_operators: 2 }, 7);

    expect(upsertMany).toHaveBeenCalledWith({ default_max_operators: 2 }, 7);
    expect(r.settings.default_max_operators).toBe(2);
    expect(r.defaultMaxChanged).toBe(true);
  });

  it("patch vazio não grava", async () => {
    const r = await SettingsService.update({}, 7);
    expect(upsertMany).not.toHaveBeenCalled();
    expect(r.defaultMaxChanged).toBe(false);
  });

  it("propaga erro de validação sem gravar", async () => {
    await expect(SettingsService.update({ default_max_operators: 0 }, 7)).rejects.toBeInstanceOf(SettingsValidationError);
    expect(upsertMany).not.toHaveBeenCalled();
  });
});

describe("SettingsService: cache e valores por empresa", () => {
  it("cada empresa tem o próprio cache: a leitura de A não serve B, e update em A não invalida B", async () => {
    const { runWithTenant, currentEmpresaId } = await import("../../../platform/tenant/tenantContext.ts");
    // valor por empresa: empresa 7 => 8, empresa 9 => 10
    findAll.mockImplementation(async () => [{ key: "default_max_operators", value: currentEmpresaId() + 1, updatedAt: new Date("2026-01-01") }]);
    SettingsService.invalidateAll();

    const a1 = await runWithTenant(7, () => SettingsService.getAll());
    const b1 = await runWithTenant(9, () => SettingsService.getAll());
    expect([a1.default_max_operators, b1.default_max_operators]).toEqual([8, 10]);
    expect(findAll).toHaveBeenCalledTimes(2);

    // dentro do TTL: cada uma serve do próprio cache
    await runWithTenant(7, () => SettingsService.getAll());
    await runWithTenant(9, () => SettingsService.getAll());
    expect(findAll).toHaveBeenCalledTimes(2);

    // invalidar A não toca B
    runWithTenant(7, () => SettingsService.invalidate());
    await runWithTenant(7, () => SettingsService.getAll());
    await runWithTenant(9, () => SettingsService.getAll());
    expect(findAll).toHaveBeenCalledTimes(3);
  });

  it("empresa sem linhas (recém-criada) usa os defaults do código, sem depender de seed", async () => {
    const { runWithTenant } = await import("../../../platform/tenant/tenantContext.ts");
    findAll.mockResolvedValue([]);
    SettingsService.invalidateAll();
    const s = await runWithTenant(42, () => SettingsService.getAll());
    expect(s).toMatchObject({ default_max_operators: 1, occupancy_timeout_s: 90, updated_at: null });
  });
});
