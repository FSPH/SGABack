import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/** Cache de configurações (5s) e tombstones. Os antigos `it.fails` foram convertidos após as correções. */
const store: { rows: Array<{ key: string; value: number; updatedAt: Date }> } = { rows: [] };
const settingModel = {
  findAll: vi.fn(async () => store.rows.map((r) => ({ ...r }))),
  upsertMany: vi.fn(async (entries: Record<string, number>) => {
    for (const [key, value] of Object.entries(entries)) {
      const row = store.rows.find((r) => r.key === key);
      if (row) { row.value = value; row.updatedAt = new Date(); }
      else store.rows.push({ key, value, updatedAt: new Date() });
    }
  }),
};
vi.mock("../models/SystemSetting.ts", () => ({ SystemSettingModel: settingModel }));

const { SettingsService } = await import("./SettingsService.ts");
const { setTombstone, getTombstone, clearAllTombstones } = await import("./OccupancyTombstones.ts");

const T0 = new Date("2026-01-01T00:00:00Z").getTime();

beforeEach(() => {
  store.rows = [];
  settingModel.findAll.mockClear();
  settingModel.upsertMany.mockClear();
  SettingsService.invalidate();
  clearAllTombstones();
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => vi.useRealTimers());

describe("11. SettingsService: cache de 5s", () => {
  it("getAll cacheia: 2a chamada em < 5s não vai ao banco; mudança externa só vale após 5s (por processo)", async () => {
    expect((await SettingsService.getOccupancyTimeoutMs())).toBe(90_000);
    store.rows.push({ key: "occupancy_timeout_s", value: 120, updatedAt: new Date() }); // outro processo gravou
    vi.setSystemTime(T0 + 4_999);
    expect(await SettingsService.getOccupancyTimeoutMs()).toBe(90_000); // ainda cacheado (lag de até 5s)
    expect(settingModel.findAll).toHaveBeenCalledTimes(1);
    vi.setSystemTime(T0 + 5_000);
    expect(await SettingsService.getOccupancyTimeoutMs()).toBe(120_000);
    expect(settingModel.findAll).toHaveBeenCalledTimes(2);
  });

  it("update invalida o cache: o novo occupancy_timeout_s vale imediatamente neste processo", async () => {
    await SettingsService.getAll(); // aquece o cache com o padrão
    await SettingsService.update({ occupancy_timeout_s: 45 }, 1);
    expect(await SettingsService.getOccupancyTimeoutMs()).toBe(45_000);
    expect((await SettingsService.getAll()).updated_at).not.toBeNull();
  });

  it("update inválido não altera nada nem invalida para um estado ruim", async () => {
    await expect(SettingsService.update({ occupancy_timeout_s: 10 }, 1)).rejects.toThrow();
    await expect(SettingsService.update({ occupancy_timeout_s: 20 }, 1)).rejects.toThrow(); // < 3x heartbeat
    expect(settingModel.upsertMany).not.toHaveBeenCalled();
    expect(await SettingsService.getOccupancyTimeoutMs()).toBe(90_000);
  });

  it("regra cruzada: idle_warning_s > metade de idle_timeout_s é rejeitado; idle_timeout_s=0 desabilita validação", async () => {
    await expect(SettingsService.update({ idle_timeout_s: 120, idle_warning_s: 100 }, 1)).rejects.toThrow();
    await expect(SettingsService.update({ idle_timeout_s: 0, idle_warning_s: 100 }, 1)).resolves.toBeTruthy();
    expect((await SettingsService.getAll()).idle_timeout_s).toBe(0);
  });

  // A liberação por ociosidade é do cliente (idle_timeout_s); heartbeats idle renovam a ocupação,
  // então idle_timeout_s > occupancy_timeout_s é uma combinação válida.
  it("aceita idle_timeout_s maior que occupancy_timeout_s (heartbeat idle renova a vaga)", async () => {
    await expect(SettingsService.update({ occupancy_timeout_s: 90, idle_timeout_s: 600 }, 1)).resolves.toBeTruthy();
    expect((await SettingsService.getAll()).idle_timeout_s).toBe(600);
  });

  it("ROOM_OCCUPANCY_TIMEOUT_MS inválido cai no padrão de 90s", async () => {
    const prev = process.env.ROOM_OCCUPANCY_TIMEOUT_MS;
    process.env.ROOM_OCCUPANCY_TIMEOUT_MS = "abc";
    try {
      SettingsService.invalidate();
      expect(await SettingsService.getOccupancyTimeoutMs()).toBe(90_000);
    } finally {
      if (prev === undefined) delete process.env.ROOM_OCCUPANCY_TIMEOUT_MS; else process.env.ROOM_OCCUPANCY_TIMEOUT_MS = prev;
    }
  });
});

describe("11. OccupancyTombstones", () => {
  const FIVE_MIN = 5 * 60_000;

  it("TTL de 5 min: presente em TTL-1ms, ausente (e removido) em TTL", () => {
    setTombstone(1, 1, "released", T0);
    expect(getTombstone(1, 1, T0 + FIVE_MIN - 1)?.reason).toBe("released");
    expect(getTombstone(1, 1, T0 + FIVE_MIN)).toBeNull();
    expect(getTombstone(1, 1, T0)).toBeNull(); // foi apagado na leitura expirada
  });

  it("chave é por sala+operador e novo set sobrescreve o motivo", () => {
    setTombstone(1, 1, "released", T0);
    setTombstone(1, 2, "expired", T0);
    setTombstone(1, 1, "expired", T0 + 1);
    expect(getTombstone(1, 1, T0 + 2)?.reason).toBe("expired");
    expect(getTombstone(2, 1, T0 + 2)).toBeNull();
  });

  it("ao atingir 5000 entradas, entradas vencidas são purgadas no próximo set", () => {
    for (let i = 0; i < 5000; i++) setTombstone(i, 1, "expired", T0);
    setTombstone(9999, 1, "released", T0 + FIVE_MIN + 1); // dispara purge
    expect(getTombstone(0, 1, T0 + FIVE_MIN + 1)).toBeNull();
    expect(getTombstone(4999, 1, T0 + FIVE_MIN + 1)).toBeNull();
    expect(getTombstone(9999, 1, T0 + FIVE_MIN + 1)?.reason).toBe("released");
  });

  it("limite 5000 com entradas ainda válidas: a nova entrada é gravada e as válidas permanecem (caracterização)", () => {
    for (let i = 0; i < 5000; i++) setTombstone(i, 1, "expired", T0);
    setTombstone(7777, 1, "released", T0 + 1);
    expect(getTombstone(7777, 1, T0 + 2)?.reason).toBe("released");
  });

  it("limite 5000 é rígido: ao inserir a 5001a entrada válida, a mais antiga é despejada e a nova fica", () => {
    for (let i = 0; i < 5000; i++) setTombstone(i, 1, "expired", T0);
    setTombstone(7777, 1, "released", T0 + 1);
    let present = 0;
    for (let i = 0; i < 5000; i++) if (getTombstone(i, 1, T0 + 2)) present++;
    expect(present).toBe(4999);
    expect(getTombstone(0, 1, T0 + 2)).toBeNull(); // a mais antiga saiu
    expect(getTombstone(1, 1, T0 + 2)?.reason).toBe("expired");
    expect(getTombstone(7777, 1, T0 + 2)?.reason).toBe("released");
  });

  it("regravar uma chave existente com o mapa cheio não despeja ninguém e a move para 'mais recente'", () => {
    for (let i = 0; i < 5000; i++) setTombstone(i, 1, "expired", T0);
    setTombstone(0, 1, "released", T0 + 1); // sobrescreve (size não cresce)
    expect(getTombstone(0, 1, T0 + 2)?.reason).toBe("released");
    expect(getTombstone(4999, 1, T0 + 2)?.reason).toBe("expired");
    setTombstone(9000, 1, "expired", T0 + 3); // agora a mais antiga é a chave 1
    expect(getTombstone(1, 1, T0 + 4)).toBeNull();
    expect(getTombstone(0, 1, T0 + 4)?.reason).toBe("released");
  });
});
