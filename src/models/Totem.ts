import { db } from "../lib/prisma.ts";

export class TotemModel {
  static async findAll(unitId?: number) {
    const where = unitId ? { unitId } : {};
    return db().totem.findMany({ 
      where,
      orderBy: { name: "asc" } 
    });
  }

  static async create(data: any) {
    return db().totem.create({ data });
  }

  static async update(id: number, data: any) {
    return db().totem.update({ where: { id }, data });
  }

  static async delete(id: number) {
    return db().totem.delete({ where: { id } });
  }
}
