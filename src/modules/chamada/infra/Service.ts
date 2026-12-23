import type { Prisma } from "@prisma/client";
import { db } from "../../../platform/db/prisma.ts";
import { uniqueIds } from "../domain/ids.ts";
import { NotFoundError } from "../../../platform/http/clientError.ts";
import { assertTenantRefs } from "./tenantRefs.ts";
import { WorkflowModel } from "./Workflow.ts";
import { isServiceIssuable } from "../application/TicketStepMove.ts";

export class ServiceModel {
  static async findAll() {
    return db().service.findMany({ orderBy: { name: "asc" } });
  }

  static async findById(id: number, client: Prisma.TransactionClient = db()) {
    return client.service.findUnique({ where: { id } });
  }

  /** Nomes por id em lote (só id e name). */
  static async namesByIds(ids: number[]): Promise<Map<number, string>> {
    if (ids.length === 0) return new Map();
    const rows = await db().service.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
    return new Map(rows.map((r): [number, string] => [r.id, r.name]));
  }

  static async create(data: any) {
    await assertTenantRefs({ unit: [data.unitId] });
    return db().service.create({ data });
  }

  static async update(id: number, data: any) {
    await assertTenantRefs({ unit: [data.unitId] });
    return db().service.update({ where: { id }, data });
  }

  static async delete(id: number) {
    return db().service.delete({ where: { id } });
  }

  static async toggleActive(id: number) {
    const service = await this.findById(id);
    if (!service) throw new NotFoundError("Serviço não encontrado");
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

  /** Substitui as salas do serviço (sem repetição: UNIQUE (service_id, room_id) no banco). */
  static async setRooms(serviceId: number, roomIds: number[]) {
    await assertTenantRefs({ service: [serviceId], room: roomIds });
    return db().$transaction([
      db().serviceRoom.deleteMany({ where: { serviceId } }),
      db().serviceRoom.createMany({
        data: uniqueIds(roomIds).map((roomId) => ({ serviceId, roomId })),
      })
    ]);
  }

  /**
   * Serviços em que o totem consegue emitir senha (regra em `isServiceIssuable`): sem fluxo ativo, precisa de sala
   * ATIVA vinculada; com fluxo ativo, a 1ª etapa precisa ter sala ativa que atenda o serviço. Lote fixo de 3 queries.
   */
  static async issuableIds(serviceIds: number[]): Promise<Set<number>> {
    const ids = uniqueIds(serviceIds);
    if (ids.length === 0) return new Set();
    const [workflows, directRooms] = await Promise.all([
      // Mesmo critério da emissão (1º fluxo ativo do serviço).
      db().workflow.findMany({ where: { serviceId: { in: ids }, isActive: true }, select: { id: true, serviceId: true }, orderBy: { id: "asc" } }),
      db().serviceRoom.findMany({ where: { serviceId: { in: ids }, room: { isActive: true } }, select: { serviceId: true } }),
    ]);
    const workflowOf = new Map<number, number>();
    for (const w of workflows) if (!workflowOf.has(w.serviceId)) workflowOf.set(w.serviceId, w.id);
    const withActiveRoom = new Set(directRooms.map((r) => r.serviceId));
    const steps = await WorkflowModel.stepInfos([...new Set(workflowOf.values())]);
    return new Set(ids.filter((id) => {
      const workflowId = workflowOf.get(id);
      return isServiceIssuable(id, withActiveRoom.has(id), workflowId === undefined ? null : steps.get(workflowId) ?? []);
    }));
  }
}
