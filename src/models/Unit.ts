import { db } from "../lib/prisma.ts";

export class UnitModel {
  static async findAll() {
    return db().unit.findMany({ orderBy: { name: "asc" } });
  }

  static async findById(id: number) {
    return db().unit.findUnique({ where: { id } });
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
    if (!unit) throw new Error("Unit not found");
    return db().unit.update({ 
      where: { id }, 
      data: { isActive: !unit.isActive } 
    });
  }
}
