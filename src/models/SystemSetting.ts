import { db } from "../lib/prisma.ts";

/** Repositório de parâmetros do sistema (chave/valor JSON). */
export class SystemSettingModel {
  static async findAll() {
    return db().systemSetting.findMany();
  }

  /** Grava várias chaves de forma atômica. */
  static async upsertMany(entries: Record<string, number>, updatedBy: number | null) {
    return db().$transaction(
      Object.entries(entries).map(([key, value]) =>
        db().systemSetting.upsert({
          where: { key },
          create: { key, value, updatedBy },
          update: { value, updatedBy },
        })
      )
    );
  }
}
