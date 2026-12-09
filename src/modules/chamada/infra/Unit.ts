import { db } from "../../../platform/db/prisma.ts";
import { NotFoundError } from "../../../platform/http/clientError.ts";

export class UnitModel {
  static async findAll() {
    return db().unit.findMany({ orderBy: { name: "asc" } });
  }

  static async findById(id: number) {
    return db().unit.findUnique({ where: { id } });
  }

  /** Nomes por id em lote (só id e name). */
  static async namesByIds(ids: number[]): Promise<Map<number, string>> {
    if (ids.length === 0) return new Map();
    const rows = await db().unit.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
    return new Map(rows.map((r): [number, string] => [r.id, r.name]));
  }

  static async create(data: any) {
    return db().unit.create({ data });
  }

  static async update(id: number, data: any) {
    return db().unit.update({ where: { id }, data });
  }

  static async delete(id: number) {
    return db().unit.delete({ where: { id } });
  }

  static async toggleActive(id: number) {
    const unit = await this.findById(id);
    if (!unit) throw new NotFoundError("Unidade não encontrada");
    return db().unit.update({ 
      where: { id }, 
      data: { isActive: !unit.isActive } 
    });
  }
}
