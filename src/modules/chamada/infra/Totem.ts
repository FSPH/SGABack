import { db } from "../../../platform/db/prisma.ts";
import { assertTenantRefs } from "./tenantRefs.ts";

export class TotemModel {
  static async findAll(unitId?: number) {
    const where = unitId ? { unitId } : {};
    return db().totem.findMany({ 
      where,
      include: {
        totemServices: {
          include: { service: true }
        }
      },
      orderBy: { name: "asc" } 
    });
  }

  static async findById(id: number) {
    return db().totem.findUnique({
      where: { id },
      include: {
        totemServices: {
          include: { service: true }
        }
      }
    });
  }

  static async create(data: any) {
    await assertTenantRefs({ unit: [data.unitId] });
    return db().totem.create({ data });
  }

  static async update(id: number, data: any) {
    await assertTenantRefs({ unit: [data.unitId] });
    return db().totem.update({ where: { id }, data });
  }

  static async delete(id: number) {
    return db().totem.delete({ where: { id } });
  }

  static async setServices(totemId: number, serviceIds: number[]) {
    await assertTenantRefs({ totem: [totemId], service: serviceIds });
    // Apaga os existentes e recria
    await db().totemService.deleteMany({
      where: { totemId }
    });
    
    if (serviceIds.length > 0) {
      const records = serviceIds.map(id => ({
        totemId,
        serviceId: id
      }));
      await db().totemService.createMany({
        data: records
      });
    }
  }
}
