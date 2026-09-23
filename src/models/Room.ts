import { db } from "../lib/prisma.ts";
import { isOperatorConnected } from "../lib/websocket.ts";

/**
 * Tempo máximo (ms) sem heartbeat para uma ocupação continuar valendo.
 * O frontend envia heartbeat a cada 15s enquanto está na sala; a margem cobre
 * o throttling de timers em abas em segundo plano (até 1 disparo/min no Chrome).
 * O `updatedAt` da ocupação guarda o último heartbeat — só `claim` e `touch`
 * devem fazer update em `room_occupancies`.
 */
export const OCCUPANCY_TIMEOUT_MS = Number(process.env.ROOM_OCCUPANCY_TIMEOUT_MS ?? 90_000);

export type OccupantInfo = {
  operator_id: number;
  operator_name: string | null;
  /** Conectado ao WebSocket neste momento (apenas informativo). */
  online: boolean;
  /** Ainda ocupa a vaga (heartbeat autenticado recente). */
  active: boolean;
  claimed_at?: Date;
};

export type ClaimResult =
  | { status: "ok"; room: NonNullable<Awaited<ReturnType<typeof RoomModel.findById>>> }
  | { status: "not_found" | "full" };

/**
 * Ocupação válida = heartbeat autenticado recente. A presença no WebSocket NÃO
 * conta: a conexão WS não é autenticada e é global por operador (não por sala).
 */
export function isOccupancyActive(o: { updatedAt: Date }, now = Date.now()): boolean {
  return now - o.updatedAt.getTime() < OCCUPANCY_TIMEOUT_MS;
}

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
      active: isOccupancyActive(o),
      claimed_at: o.claimedAt,
    }));
  }

  static async isOccupant(roomId: number, operatorId: number): Promise<boolean> {
    const row = await db().roomOccupancy.findUnique({
      where: { roomId_operatorId: { roomId, operatorId } },
    });
    return !!row;
  }

  /** Formata sala + ocupantes no formato snake_case usado pelas APIs. */
  static async formatWithOccupants(room: any) {
    const occupants = await this.listOccupants(room.id);
    const activeOccupants = occupants.filter((o) => o.active);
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
      occupants_active: activeOccupants.length,
      operator_id: activeOccupants[0]?.operator_id ?? null,
      operator_name: activeOccupants[0]?.operator_name ?? null,
      is_occupied: activeOccupants.length >= maxOperators ? 1 : 0,
    };
  }

  /**
   * Ocupa uma vaga na sala. Executa em transação com lock da linha da sala para
   * que dois operadores concorrentes não passem ambos pela verificação de limite.
   */
  static async claim(id: number, operatorId: number, operatorName?: string): Promise<ClaimResult> {
    return db().$transaction(async (tx): Promise<ClaimResult> => {
      await tx.$queryRaw`SELECT id FROM "rooms" WHERE id = ${id} FOR UPDATE`;

      const room = await tx.room.findUnique({ where: { id } });
      if (!room) return { status: "not_found" };

      const occupants = await tx.roomOccupancy.findMany({ where: { roomId: id } });
      const existing = occupants.find((o) => o.operatorId === operatorId);

      if (existing) {
        // Renova o heartbeat (e o nome, se mudou)
        await tx.roomOccupancy.update({
          where: { id: existing.id },
          data: { updatedAt: new Date(), ...(operatorName ? { operatorName } : {}) },
        });
        return { status: "ok", room };
      }

      // Remove ocupantes que saíram (sem heartbeat além do limite) para liberar vagas
      const stale = occupants.filter((o) => !isOccupancyActive(o));
      if (stale.length > 0) {
        await tx.roomOccupancy.deleteMany({ where: { id: { in: stale.map((o) => o.id) } } });
      }

      const activeCount = occupants.length - stale.length;
      if (activeCount >= (room.maxOperators ?? 1)) {
        return { status: "full" };
      }

      await tx.roomOccupancy.create({
        data: {
          roomId: id,
          operatorId,
          operatorName: operatorName ?? null,
        },
      });

      return { status: "ok", room };
    });
  }

  /**
   * Heartbeat do operador na sala: renova a ocupação.
   * Retorna false se o operador não é (mais) ocupante da sala.
   */
  static async touch(roomId: number, operatorId: number): Promise<boolean> {
    const { count } = await db().roomOccupancy.updateMany({
      where: { roomId, operatorId },
      data: { updatedAt: new Date() },
    });
    return count > 0;
  }

  /**
   * Remove as ocupações sem heartbeat dentro do limite e retorna as removidas.
   * O filtro é feito no banco (não varre a tabela inteira).
   */
  static async deleteStaleOccupancies(now = Date.now()) {
    const cutoff = new Date(now - OCCUPANCY_TIMEOUT_MS);
    const stale = await db().roomOccupancy.findMany({ where: { updatedAt: { lt: cutoff } } });
    if (stale.length > 0) {
      await db().roomOccupancy.deleteMany({ where: { id: { in: stale.map((o) => o.id) } } });
    }
    return stale;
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
