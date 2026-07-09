import { db } from "../lib/prisma.ts";

export class ServiceModel {
  static async findAll() {
    return db().service.findMany({ orderBy: { name: "asc" } });
  }

  static async findById(id: number) {
    return db().service.findUnique({ where: { id } });
  }

  static async create(data: any) {
    return db().service.create({ data });
  }

  static async update(id: number, data: any) {
    return db().service.update({ where: { id }, data });
  }

  static async delete(id: number) {
    return db().service.delete({ where: { id } });
  }

  static async toggleActive(id: number) {
    const service = await this.findById(id);
    if (!service) throw new Error("Service not found");
    return db().service.update({ 
      where: { id }, 
      data: { isActive: !service.isActive } 
    });
  }

  static async getRooms(serviceId: number) {
    return db().serviceRoom.findMany({
      where: { serviceId },
      include: { room: true },
      orderBy: { room: { name: "asc" } },
    });
  }

  static async setRooms(serviceId: number, roomIds: number[]) {
    return db().$transaction([
      db().serviceRoom.deleteMany({ where: { serviceId } }),
      db().serviceRoom.createMany({
        data: roomIds.map((roomId: number) => ({ serviceId, roomId })),
      })
    ]);
  }
}
