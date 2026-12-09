import type { CatalogItem, PermissionTableRepository } from "../application/ports.ts";
import type { Db } from "./prismaDb.ts";

/** Tabela `permissions` (catálogo global, alvo das FKs de role_permissions / overrides). */
export class PrismaPermissionTableRepository implements PermissionTableRepository {
  constructor(private readonly db: Db) {}

  async sync(items: readonly CatalogItem[]): Promise<void> {
    for (const item of items) {
      await this.db.permission.upsert({
        where: { key: item.key },
        create: { key: item.key, modulo: item.module, descricao: item.descricao, platformOnly: item.platformOnly === true },
        update: { modulo: item.module, descricao: item.descricao, platformOnly: item.platformOnly === true },
      });
    }
  }
}
