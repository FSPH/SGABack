import { z } from "zod";
import { SystemSettingModel } from "../infra/SystemSetting.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";

/** Intervalo (s) do heartbeat do cliente. Constante exposta; não configurável. */
export const HEARTBEAT_INTERVAL_S = 15;

export type OccupancySettings = {
  default_max_operators: number;
  occupancy_timeout_s: number;
  /** 0 = ociosidade desabilitada */
  idle_timeout_s: number;
  idle_warning_s: number;
};

export type SettingsDTO = OccupancySettings & {
  heartbeat_interval_s: number;
  updated_at: string | null;
};

export type SettingsPatch = Partial<OccupancySettings>;

const CACHE_TTL_MS = 5_000;
const KEYS = ["default_max_operators", "occupancy_timeout_s", "idle_timeout_s", "idle_warning_s"] as const;

/** Defaults em código. `ROOM_OCCUPANCY_TIMEOUT_MS` é fallback do timeout de ocupação. */
export function getDefaults(): OccupancySettings {
  const envMs = Number(process.env.ROOM_OCCUPANCY_TIMEOUT_MS);
  return {
    default_max_operators: 1,
    occupancy_timeout_s: Number.isFinite(envMs) && envMs > 0 ? Math.round(envMs / 1000) : 90,
    idle_timeout_s: 600,
    idle_warning_s: 60,
  };
}

const intField = z.number({ invalid_type_error: "Deve ser um número" }).int("Deve ser um inteiro");

const patchSchema = z.object({
  default_max_operators: intField.min(1, "Mínimo 1").max(50, "Máximo 50"),
  occupancy_timeout_s: intField.min(30, "Mínimo 30").max(600, "Máximo 600"),
  idle_timeout_s: intField
    .min(0, "Mínimo 0")
    .max(86400, "Máximo 86400")
    .refine((v) => v === 0 || v >= 60, "Use 0 (desabilita) ou no mínimo 60"),
  idle_warning_s: intField.min(0, "Mínimo 0").max(86400, "Máximo 86400"),
}).partial();

export class SettingsValidationError extends Error {
  constructor(public fields: Record<string, string>) {
    super("Configurações inválidas");
  }
}

/** Cache por empresa: as configurações são de cada empresa (nunca uma entrada serve a outra). */
const caches = new Map<number, { at: number; value: SettingsDTO }>();

export class SettingsService {
  /** Descarta o cache da empresa do contexto (após gravar as configurações dela). */
  static invalidate() {
    caches.delete(currentEmpresaId());
  }

  /** Descarta o cache de todas as empresas (uso em testes). */
  static invalidateAll() {
    caches.clear();
  }

  /** Defaults sobrepostos pelas linhas do banco da empresa (sem exigir linhas pré-existentes: empresa nova usa os defaults). */
  static async getAll(): Promise<SettingsDTO> {
    const empresaId = currentEmpresaId();
    const cache = caches.get(empresaId);
    if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.value;

    const rows = await SystemSettingModel.findAll();
    const merged: OccupancySettings = getDefaults();
    let updatedAt: Date | null = null;
    for (const row of rows) {
      if ((KEYS as readonly string[]).includes(row.key) && typeof row.value === "number") {
        (merged as any)[row.key] = row.value;
      }
      if (!updatedAt || row.updatedAt > updatedAt) updatedAt = row.updatedAt;
    }

    const value: SettingsDTO = {
      ...merged,
      heartbeat_interval_s: HEARTBEAT_INTERVAL_S,
      updated_at: updatedAt ? updatedAt.toISOString() : null,
    };
    caches.set(empresaId, { at: Date.now(), value });
    return value;
  }

  static async getOccupancyTimeoutMs(): Promise<number> {
    return (await this.getAll()).occupancy_timeout_s * 1000;
  }

  /** Máximo efetivo de operadores: override da sala ou padrão global. */
  static async resolveMaxOperators(room: { maxOperators?: number | null }): Promise<number> {
    return room.maxOperators ?? (await this.getAll()).default_max_operators;
  }

  /** Valida o patch (tipos + regras cruzadas sobre o resultado mesclado). Lança SettingsValidationError. */
  static async validatePatch(raw: unknown): Promise<SettingsPatch> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new SettingsValidationError({ body: "Corpo inválido" });
    }
    const parsed = patchSchema.safeParse(raw);
    const fields: Record<string, string> = {};
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? "body");
        if (!fields[key]) fields[key] = issue.message;
      }
      throw new SettingsValidationError(fields);
    }

    const patch = parsed.data as SettingsPatch;
    const current = await this.getAll();
    const next = { ...current, ...patch };

    if (patch.occupancy_timeout_s !== undefined && next.occupancy_timeout_s < 3 * HEARTBEAT_INTERVAL_S) {
      fields.occupancy_timeout_s = `Deve ser no mínimo ${3 * HEARTBEAT_INTERVAL_S}s (3x o intervalo de heartbeat)`;
    }
    // Aviso só faz sentido com a ociosidade habilitada
    if (
      (patch.idle_warning_s !== undefined || patch.idle_timeout_s !== undefined) &&
      next.idle_timeout_s > 0 &&
      next.idle_warning_s > next.idle_timeout_s / 2
    ) {
      fields.idle_warning_s = "Deve ser no máximo metade de idle_timeout_s";
    }
    if (Object.keys(fields).length > 0) throw new SettingsValidationError(fields);
    return patch;
  }

  /** Atualização parcial. Retorna as configurações novas e o que mudou. */
  static async update(raw: unknown, updatedBy: number | null) {
    const patch = await this.validatePatch(raw);
    const before = await this.getAll();
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined) as [string, number][];
    if (entries.length > 0) {
      await SystemSettingModel.upsertMany(Object.fromEntries(entries), updatedBy);
    }
    this.invalidate();
    const settings = await this.getAll();
    return {
      settings,
      defaultMaxChanged: settings.default_max_operators !== before.default_max_operators,
    };
  }
}
