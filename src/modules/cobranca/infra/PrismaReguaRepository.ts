import type { ReguaRepository } from "../application/ports.ts";
import { CAMPOS_REGUA, type Regua, type ReguaParcial } from "../domain/regua.ts";
import type { Db } from "./prismaDb.ts";

/** billing_regua: linha GLOBAL (empresa_id NULL; única pelo índice parcial billing_regua_global_key) e override por empresa (campos NULL herdam). */
export class PrismaReguaRepository implements ReguaRepository {
  constructor(private readonly db: Db) {}

  async getGlobal(): Promise<Regua | null> {
    const r = await this.db.billingRegua.findFirst({ where: { empresaId: null } });
    if (!r || r.trialDays === null || r.diasAviso === null || r.diasRestrita === null || r.diasSuspensa === null || r.diasCortada === null || r.staleHours === null) return null;
    return { trialDays: r.trialDays, diasAviso: r.diasAviso, diasRestrita: r.diasRestrita, diasSuspensa: r.diasSuspensa, diasCortada: r.diasCortada, staleHours: r.staleHours };
  }

  async saveGlobal(regua: Regua, updatedBy: number | null): Promise<void> {
    const { count } = await this.db.billingRegua.updateMany({ where: { empresaId: null }, data: { ...regua, updatedBy } });
    if (count === 0) await this.db.billingRegua.create({ data: { empresaId: null, ...regua, updatedBy } });
  }

  async getOverride(empresaId: number): Promise<ReguaParcial | null> {
    const r = await this.db.billingRegua.findUnique({ where: { empresaId } });
    if (!r) return null;
    const out: { -readonly [K in keyof Regua]?: number } = {};
    for (const campo of CAMPOS_REGUA) if (r[campo] !== null) out[campo] = r[campo];
    return out;
  }

  async saveOverride(empresaId: number, override: ReguaParcial, updatedBy: number | null): Promise<void> {
    const data = { trialDays: override.trialDays ?? null, diasAviso: override.diasAviso ?? null, diasRestrita: override.diasRestrita ?? null, diasSuspensa: override.diasSuspensa ?? null, diasCortada: override.diasCortada ?? null, staleHours: override.staleHours ?? null, updatedBy };
    await this.db.billingRegua.upsert({ where: { empresaId }, update: data, create: { empresaId, ...data } });
  }

  async deleteOverride(empresaId: number): Promise<boolean> {
    const { count } = await this.db.billingRegua.deleteMany({ where: { empresaId } });
    return count > 0;
  }
}
