import { db } from "../lib/prisma.ts";
import { isOperatorConnected } from "../lib/websocket.ts";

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

  static async claim(id: number, operatorId: number, operatorName?: string) {
    const room = await this.findById(id);
    if (!room) return null;

    // Se já pertencer ao mesmo operador, permite o acesso (idempotente)
    if (room.operatorId === operatorId) {
      // Atualiza o nome caso tenha mudado
      if (operatorName && (room as any).operatorName !== operatorName) {
        return db().room.update({ where: { id }, data: { operatorName } });
      }
      return room;
    }

    // Se a sala estiver ocupada por outro operador
    if (room.operatorId !== null) {
      // Verifica se o operador atual da sala está ativo (online no websocket)
      const active = isOperatorConnected(room.operatorId);
      if (active) {
        // Bloqueia com conflito se o outro operador estiver online
        return null;
      }
    }

    // Caso contrário (sala livre ou operador antigo desconectado), assume a sala
    return db().room.update({
      where: { id },
      data: { operatorId, operatorName: operatorName ?? null },
    });
  }


  static async release(id: number, operatorId: number) {
    const room = await this.findById(id);
    if (!room) return null;

    // Se já estiver liberada, sucesso
    if (room.operatorId === null) {
      return room;
    }

    // Se pertencer a outro operador, nega a liberação
    if (room.operatorId !== operatorId) {
      return null;
    }

    // Libera a sala
    await db().room.update({
      where: { id },
      data: { operatorId: null, operatorName: null },
    });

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
