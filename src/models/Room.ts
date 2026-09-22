import { db } from "../lib/prisma.ts";
import { isOperatorConnected } from "../lib/websocket.ts";

export type OccupantInfo = {
  operator_id: number;
  operator_name: string | null;
  online: boolean;
  claimed_at?: Date;
};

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

  static async listOccupants(roomId: number): Promise<OccupantInfo[]> {
    const rows = await db().roomOccupancy.findMany({
      where: { roomId },
      orderBy: { claimedAt: "asc" },
    });
    return rows.map((o) => ({
      operator_id: o.operatorId,
      operator_name: o.operatorName,
      online: isOperatorConnected(o.operatorId),
      claimed_at: o.claimedAt,
    }));
  }

  static async isOccupant(roomId: number, operatorId: number): Promise<boolean> {
    const row = await db().roomOccupancy.findUnique({
      where: { roomId_operatorId: { roomId, operatorId } },
    });
    return !!row;
  }

  static async countOnlineOccupants(roomId: number): Promise<number> {
    const occupants = await this.listOccupants(roomId);
    return occupants.filter((o) => o.online).length;
  }

  static async isRoomFull(roomId: number): Promise<boolean> {
    const room = await this.findById(roomId);
    if (!room) return true;
    const online = await this.countOnlineOccupants(roomId);
    return online >= (room.maxOperators ?? 1);
  }

  /** Formata sala + ocupantes no formato snake_case usado pelas APIs. */
  static async formatWithOccupants(room: any) {
    const occupants = await this.listOccupants(room.id);
    const onlineCount = occupants.filter((o) => o.online).length;
    const maxOperators = room.maxOperators ?? 1;
    return {
      ...room,
      is_active: room.isActive ? 1 : 0,
      can_finalize: room.canFinalize ? 1 : 0,
      unit_id: room.unitId,
      room_type: room.roomType,
      max_capacity: room.maxCapacity,
      max_operators: maxOperators,
      priority_alternation_count: room.priorityAlternationCount ?? 0,
      occupants,
      occupants_online: onlineCount,
      operator_id: occupants[0]?.operator_id ?? null,
      operator_name: occupants[0]?.operator_name ?? null,
      is_occupied: onlineCount >= maxOperators ? 1 : 0,
    };
  }

  static async claim(id: number, operatorId: number, operatorName?: string) {
    const room = await this.findById(id);
    if (!room) return null;

    const existing = await db().roomOccupancy.findUnique({
      where: { roomId_operatorId: { roomId: id, operatorId } },
    });

    if (existing) {
      if (operatorName && existing.operatorName !== operatorName) {
        await db().roomOccupancy.update({
          where: { id: existing.id },
          data: { operatorName },
        });
      }
      return this.findById(id);
    }

    const maxOperators = room.maxOperators ?? 1;
    const onlineCount = await this.countOnlineOccupants(id);
    if (onlineCount >= maxOperators) {
      return null;
    }

    // Remove ocupantes offline órfãos para liberar slots (e limpar DB)
    const occupants = await db().roomOccupancy.findMany({ where: { roomId: id } });
    for (const o of occupants) {
      if (!isOperatorConnected(o.operatorId)) {
        await db().roomOccupancy.delete({ where: { id: o.id } });
      }
    }

    const onlineAfterCleanup = await this.countOnlineOccupants(id);
    if (onlineAfterCleanup >= maxOperators) {
      return null;
    }

    await db().roomOccupancy.create({
      data: {
        roomId: id,
        operatorId,
        operatorName: operatorName ?? null,
      },
    });

    return this.findById(id);
  }

  static async release(id: number, operatorId: number) {
    const room = await this.findById(id);
    if (!room) return null;

    const existing = await db().roomOccupancy.findUnique({
      where: { roomId_operatorId: { roomId: id, operatorId } },
    });

    if (!existing) {
      // Já liberado — sucesso idempotente se a sala não tem esse ocupante
      return room;
    }

    await db().roomOccupancy.delete({ where: { id: existing.id } });
    return this.findById(id);
  }

  /** Liberação forçada (admin): remove um ocupante ou todos. */
  static async forceRelease(roomId: number, operatorId?: number) {
    const room = await this.findById(roomId);
    if (!room) return null;

    if (operatorId != null && Number.isFinite(operatorId)) {
      await db().roomOccupancy.deleteMany({
        where: { roomId, operatorId },
      });
    } else {
      await db().roomOccupancy.deleteMany({ where: { roomId } });
    }

    return this.findById(roomId);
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
