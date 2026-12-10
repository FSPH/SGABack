import { Prisma } from "@prisma/client";
import { db } from "../../../platform/db/prisma.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";

/** Repositório de parâmetros do sistema (chave/valor JSON), por empresa (PK composta empresa+chave). */
export class SystemSettingModel {
  static async findAll() {
    return db().systemSetting.findMany();
  }

  /** Grava várias chaves (valor JSON; `Prisma.JsonNull` grava JSON null) de forma atômica. */
  static async upsertMany(
    entries: Record<string, Prisma.InputJsonValue | typeof Prisma.JsonNull>,
    updatedBy: number | null
  ) {
    const empresaOperadoraId = currentEmpresaId();
    return db().$transaction(
      Object.entries(entries).map(([key, value]) =>
        db().systemSetting.upsert({
          where: { empresaOperadoraId_key: { empresaOperadoraId, key } },
          create: { empresaOperadoraId, key, value, updatedBy },
          update: { value, updatedBy },
        })
      )
    );
  }
}
