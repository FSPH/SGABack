import { db } from "../lib/prisma.ts";

export class RoomModel {
  static async findAll() {
    return db().room.findMany({ orderBy: { name: "asc" } });
  }

  static async findById(id: number) {
    return db().room.findUnique({ where: { id } });
  }

  static async create(data: any) {
    return db().room.create({ data });
  }

  static async update(id: number, data: any) {
    return db().room.update({ where: { id }, data });
  }

  static async claim(id: number, operatorId: number) {
    const where: any = {
      id,
      OR: [
        { operatorId: null },
        { operatorId },
      ],
    };

    const result = await db().room.updateMany({
      where,
      data: { operatorId } as any,
    });

    if (result.count === 0) {
      return null;
    }

    return this.findById(id);
  }

  static async release(id: number, operatorId: number) {
    const result = await db().room.updateMany({
      where: { id, operatorId } as any,
      data: { operatorId: null } as any,
    });

    if (result.count === 0) {
      return null;
    }

    return this.findById(id);
  }

  static async delete(id: number) {
    return db().room.delete({ where: { id } });
  }

  static async toggleActive(id: number) {
    const room = await this.findById(id);
    if (!room) throw new Error("Room not found");
    return db().room.update({ where: { id }, data: { isActive: !room.isActive } });
  }
}
