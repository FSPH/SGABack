import { Prisma } from "@prisma/client";
import { z } from "zod";
import { SystemSettingModel } from "../infra/SystemSetting.ts";
import { AnalyticsModel } from "../infra/AnalyticsModel.ts";
import { DEFAULT_TIMEZONE, isValidTimezone, zodIssues, type FilterIssue } from "../domain/analytics/filters.ts";
import type { TargetConfig, TargetOverride } from "../domain/analytics/sla.ts";

/** Metas de SLA e fuso do analytics (system_settings, chaves `analytics.*`; separado do SettingsService de ocupação). */

export const KEY_TIMEZONE = "analytics.timezone";
export const KEY_DEFAULT_WAIT = "analytics.defaultWaitMinutes";
export const KEY_OVERRIDES = "analytics.slaOverrides";
export const MAX_OVERRIDES = 200;

export class AnalyticsValidationError extends Error {
  constructor(public issues: FilterIssue[]) {
    super("validation");
  }
}

const minutes = z.number().int().min(1).max(1440);

const overrideSchema = z.object({
  serviceId: z.number().int().positive().optional(),
  unitId: z.number().int().positive().optional(),
  priority: z.enum(["priority", "normal"]).optional(),
  waitMinutes: minutes,
}).strict();

export const targetsBodySchema = z.object({
  defaultWaitMinutes: minutes.nullable().optional(),
  overrides: z.array(overrideSchema).max(MAX_OVERRIDES).optional(),
  timezone: z.string().optional(),
}).strict();

export interface TargetsSettings extends TargetConfig {
  timezone: string;
}

function parseStoredOverrides(value: unknown): TargetOverride[] {
  const parsed = z.array(overrideSchema).safeParse(value);
  return parsed.success ? (parsed.data as TargetOverride[]) : [];
}

export class AnalyticsTargetsService {
  /** Lê as configurações; valores ausentes/corrompidos caem nos padrões (fail-soft para leitura). */
  static async load(): Promise<TargetsSettings> {
    const all = await SystemSettingModel.findAll();
    const byKey = new Map(all.map((s) => [s.key, s.value]));
    const tz = byKey.get(KEY_TIMEZONE);
    const def = byKey.get(KEY_DEFAULT_WAIT);
    const defParsed = minutes.safeParse(def);
    return {
      timezone: isValidTimezone(tz) ? tz : DEFAULT_TIMEZONE,
      defaultWaitMinutes: defParsed.success ? defParsed.data : null,
      overrides: parseStoredOverrides(byKey.get(KEY_OVERRIDES)),
    };
  }

  static async get() {
    const [settings, services] = await Promise.all([this.load(), AnalyticsModel.listServices()]);
    return {
      timezone: settings.timezone,
      defaultWaitMinutes: settings.defaultWaitMinutes,
      services: services.map((s) => ({ serviceId: s.id, name: s.name, slaMinutes: s.slaMinutes })),
      overrides: settings.overrides,
    };
  }

  /** Atualização parcial. Valida formato e a existência de serviceId/unitId no banco. */
  static async update(body: unknown, updatedBy: number | null) {
    const parsed = targetsBodySchema.safeParse(body);
    if (!parsed.success) throw new AnalyticsValidationError(zodIssues(parsed.error));
    const data = parsed.data;
    const issues: FilterIssue[] = [];

    if (data.timezone !== undefined && !isValidTimezone(data.timezone)) {
      issues.push({ path: "timezone", message: "Fuso horário não suportado" });
    }

    if (data.overrides) {
      const seen = new Set<string>();
      data.overrides.forEach((o, i) => {
        const key = `${o.serviceId ?? "*"}|${o.unitId ?? "*"}|${o.priority ?? "*"}`;
        if (seen.has(key)) issues.push({ path: `overrides.${i}`, message: "Override duplicado" });
        seen.add(key);
      });
      const serviceIds = [...new Set(data.overrides.flatMap((o) => (o.serviceId ? [o.serviceId] : [])))];
      const unitIds = [...new Set(data.overrides.flatMap((o) => (o.unitId ? [o.unitId] : [])))];
      const [okServices, okUnits] = await Promise.all([
        AnalyticsModel.existingServiceIds(serviceIds),
        AnalyticsModel.existingUnitIds(unitIds),
      ]);
      data.overrides.forEach((o, i) => {
        if (o.serviceId && !okServices.has(o.serviceId)) issues.push({ path: `overrides.${i}.serviceId`, message: "Serviço inexistente" });
        if (o.unitId && !okUnits.has(o.unitId)) issues.push({ path: `overrides.${i}.unitId`, message: "Unidade inexistente" });
      });
    }
    if (issues.length > 0) throw new AnalyticsValidationError(issues);

    const entries: Record<string, Prisma.InputJsonValue | typeof Prisma.JsonNull> = {};
    if (data.timezone !== undefined) entries[KEY_TIMEZONE] = data.timezone;
    if (data.defaultWaitMinutes !== undefined) {
      entries[KEY_DEFAULT_WAIT] = data.defaultWaitMinutes === null ? Prisma.JsonNull : data.defaultWaitMinutes;
    }
    if (data.overrides !== undefined) entries[KEY_OVERRIDES] = data.overrides as Prisma.InputJsonValue;
    if (Object.keys(entries).length > 0) await SystemSettingModel.upsertMany(entries, updatedBy);
    return this.get();
  }
}
