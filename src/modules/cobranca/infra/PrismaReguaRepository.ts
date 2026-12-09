import type { ReguaRepository } from "../application/ports.ts";
import type { Regua } from "../domain/regua.ts";
import type { Db } from "./prismaDb.ts";

/** billing_regua, linha GLOBAL (empresa_id NULL; única pelo índice parcial billing_regua_global_key). */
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
}
