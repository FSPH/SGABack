import { db } from "../lib/prisma.ts";
import { isOperatorConnected } from "../lib/websocket.ts";
import { SettingsService } from "../services/SettingsService.ts";
import { clearTombstone, setTombstone } from "../services/OccupancyTombstones.ts";

/**
 * Ocupação válida = heartbeat autenticado recente. O `updatedAt` da ocupação guarda o
 * último heartbeat "ativo"; o TTL vem do SettingsService (`occupancy_timeout_s`) e é
 * passado como `timeoutMs`. Heartbeat com `idle: true` NÃO renova `updatedAt` (só grava
 * `idle=true`), então a vaga de um operador ocioso expira pelo TTL normal.
 */
export type OccupantInfo = {
  operator_id: number;
  operator_name: string | null;
  claimed_at: Date;
  /** Último heartbeat ativo (= updatedAt). */
  last_seen_at: Date;
  idle: boolean;
  /** Conectado ao WebSocket autenticado neste momento. */
  connected: boolean;
  /** Compatibilidade: igual a `connected`. */
  online: boolean;
  /** Compatibilidade: ainda ocupa a vaga (heartbeat dentro do TTL). */
  active: boolean;
};

export type RoomRow = NonNullable<Awaited<ReturnType<typeof RoomModel.findById>>>;

export type ClaimResult =
  | { status: "ok"; room: RoomRow }
  | { status: "not_found" | "full" | "inactive" };

export type RemovedOccupancy = {
  id: number;
  roomId: number;
  operatorId: number;
  operatorName: string | null;
  claimedAt: Date;
  updatedAt: Date;
  idle: boolean;
};

export function isOccupancyActive(o: { updatedAt: Date }, timeoutMs: number, now = Date.now()): boolean {
  return now - o.updatedAt.getTime() < timeoutMs;
}

type RawRemoved = {
  id: number;
  room_id: number;
  operator_id: number;
  operator_name: string | null;
  claimed_at: Date;
  updatedAt: Date;
  idle: boolean;
};

export class RoomModel {
  static async findAll() {
    return db().room.findMany({ orderBy: { name: "asc" } });
  }

  static async findById(id: number) {
    return db().room.findUnique({ where: { id } });
  }

  /** Salas sem override (usam o padrão global de operadores). */
  static async findUsingDefaultMax() {
    return db().room.findMany({ where: { maxOperators: null } });
  }

  static async create(data: any) {
    return db().room.create({ data });
  }

  static async update(id: number, data: any) {
    return db().room.update({ where: { id }, data });
  }

  static toOccupantInfo(o: any, timeoutMs: number, now = Date.now()): OccupantInfo {
    const connected = isOperatorConnected(o.operatorId);
    return {
      operator_id: o.operatorId,
      operator_name: o.operatorName,
      claimed_at: o.claimedAt,
      last_seen_at: o.updatedAt,
      idle: !!o.idle,
      connected,
      online: connected,
      active: isOccupancyActive(o, timeoutMs, now),
    };
  }

  static async listOccupants(roomId: number, timeoutMs?: number): Promise<OccupantInfo[]> {
    const ttl = timeoutMs ?? (await SettingsService.getOccupancyTimeoutMs());
    const rows = await db().roomOccupancy.findMany({
      where: { roomId },
      orderBy: { claimedAt: "asc" },
    });
    const now = Date.now();
    return rows.map((o) => this.toOccupantInfo(o, ttl, now));
  }

  /** Verdadeiro só se o operador ocupa a sala E a ocupação não expirou (TTL). */
  static async isOccupant(roomId: number, operatorId: number, timeoutMs?: number): Promise<boolean> {
    const row = await db().roomOccupancy.findUnique({
      where: { roomId_operatorId: { roomId, operatorId } },
    });
    if (!row) return false;
    const ttl = timeoutMs ?? (await SettingsService.getOccupancyTimeoutMs());
    return isOccupancyActive(row, ttl);
  }

  /** Estado de ocupação da sala (usado por eventos WS). Null se a sala não existe. */
  static async getOccupancyState(roomId: number, room?: RoomRow | null) {
    const r = room ?? (await this.findById(roomId));
    if (!r) return null;
    const occupants = await this.listOccupants(roomId);
    return this.buildState(r, occupants);
  }

  private static async buildState(room: any, occupants: OccupantInfo[]) {
    return {
      is_active: !!room.isActive,
      max_operators: await SettingsService.resolveMaxOperators(room),
      max_operators_override: (room.maxOperators ?? null) as number | null,
      occupants,
      occupied_count: occupants.filter((o) => o.active).length,
    };
  }

  /** Formata sala + ocupantes no formato snake_case usado pelas APIs (RoomDTO). */
  static async formatWithOccupants(room: any) {
    const occupants = await this.listOccupants(room.id);
    const state = await this.buildState(room, occupants);
    const activeOccupants = occupants.filter((o) => o.active);
    return {
      ...room,
      is_active: room.isActive ? 1 : 0,
      can_finalize: room.canFinalize ? 1 : 0,
      unit_id: room.unitId,
      room_type: room.roomType,
      max_capacity: room.maxCapacity,
      max_operators: state.max_operators,
      max_operators_override: state.max_operators_override,
      occupied_count: state.occupied_count,
      priority_alternation_count: room.priorityAlternationCount ?? 0,
      occupants,
      occupants_active: state.occupied_count,
      operator_id: activeOccupants[0]?.operator_id ?? null,
      operator_name: activeOccupants[0]?.operator_name ?? null,
      is_occupied: state.occupied_count >= state.max_operators ? 1 : 0,
    };
  }

  /**
   * Ocupa uma vaga na sala. Executa em transação com lock da linha da sala para
   * que dois operadores concorrentes não passem ambos pela verificação de limite.
   * Sala inativa é rejeitada; operador já ocupante apenas renova.
   */
  static async claim(id: number, operatorId: number, operatorName?: string): Promise<ClaimResult> {
    const timeoutMs = await SettingsService.getOccupancyTimeoutMs();

    const result = await db().$transaction(async (tx): Promise<ClaimResult> => {
      await tx.$queryRaw`SELECT id FROM "rooms" WHERE id = ${id} FOR UPDATE`;

      const room = await tx.room.findUnique({ where: { id } });
      if (!room) return { status: "not_found" };
      if (!room.isActive) return { status: "inactive" };

      const max = await SettingsService.resolveMaxOperators(room);
      const occupants = await tx.roomOccupancy.findMany({ where: { roomId: id } });
      const existing = occupants.find((o) => o.operatorId === operatorId);

      if (existing) {
        // Renova o heartbeat (e o nome, se mudou) e zera a ociosidade
        await tx.roomOccupancy.update({
          where: { id: existing.id },
          data: { updatedAt: new Date(), idle: false, ...(operatorName ? { operatorName } : {}) },
        });
        return { status: "ok", room };
      }

      // Remove ocupantes que saíram (sem heartbeat além do limite) para liberar vagas
      const stale = occupants.filter((o) => !isOccupancyActive(o, timeoutMs));
      if (stale.length > 0) {
        await tx.roomOccupancy.deleteMany({ where: { id: { in: stale.map((o) => o.id) } } });
      }

      // Reduzir max_operators abaixo da ocupação não derruba ninguém: só bloqueia novos claims
      if (occupants.length - stale.length >= max) {
        return { status: "full" };
      }

      await tx.roomOccupancy.create({
        data: { roomId: id, operatorId, operatorName: operatorName ?? null },
      });
      return { status: "ok", room };
    });

    if (result.status === "ok") clearTombstone(id, operatorId);
    return result;
  }

  /**
   * Heartbeat do operador na sala. Nunca ocupa vaga: só atualiza ocupação existente e não expirada.
   * - idle=false: renova `updatedAt` e zera `idle`.
   * - idle=true: só grava `idle=true`, SEM renovar `updatedAt` (a vaga expira pelo TTL).
   * Retorna false se o operador não é (mais) ocupante.
   */
  static async touch(
    roomId: number,
    operatorId: number,
    opts: { idle?: boolean; timeoutMs?: number } = {}
  ): Promise<boolean> {
    const timeoutMs = opts.timeoutMs ?? (await SettingsService.getOccupancyTimeoutMs());
    const cutoff = new Date(Date.now() - timeoutMs);

    if (opts.idle) {
      // updateMany renovaria o @updatedAt automaticamente; SQL direto preserva o último heartbeat ativo.
      const count = await db().$executeRaw`
        UPDATE "room_occupancies" SET "idle" = true
        WHERE "room_id" = ${roomId} AND "operator_id" = ${operatorId} AND "updatedAt" > ${cutoff}`;
      return count > 0;
    }

    const { count } = await db().roomOccupancy.updateMany({
      where: { roomId, operatorId, updatedAt: { gt: cutoff } },
      data: { updatedAt: new Date(), idle: false },
    });
    return count > 0;
  }

  /**
   * Remove atomicamente (DELETE ... RETURNING) as ocupações sem heartbeat dentro do limite
   * e retorna exatamente as removidas — duas varreduras concorrentes nunca removem a mesma linha.
   */
  static async deleteStaleOccupancies(now = Date.now(), timeoutMs?: number): Promise<RemovedOccupancy[]> {
    const ttl = timeoutMs ?? (await SettingsService.getOccupancyTimeoutMs());
    const cutoff = new Date(now - ttl);
    const rows = await db().$queryRaw<RawRemoved[]>`
      DELETE FROM "room_occupancies" WHERE "updatedAt" < ${cutoff}
      RETURNING "id", "room_id", "operator_id", "operator_name", "claimed_at", "updatedAt", "idle"`;
    return rows.map((r) => ({
      id: r.id,
      roomId: r.room_id,
      operatorId: r.operator_id,
      operatorName: r.operator_name,
      claimedAt: r.claimed_at,
      updatedAt: r.updatedAt,
      idle: r.idle,
    }));
  }

  /** Liberação pelo próprio operador. Idempotente; retorna se ele era ocupante. */
  static async release(roomId: number, operatorId: number): Promise<boolean> {
    const { count } = await db().roomOccupancy.deleteMany({ where: { roomId, operatorId } });
    return count > 0;
  }

  /** Liberação forçada (admin): remove um ocupante ou todos e retorna as linhas removidas. */
  static async forceRelease(roomId: number, operatorId?: number) {
    const removed = await db().$transaction(async (tx) => {
      const where = operatorId != null ? { roomId, operatorId } : { roomId };
      const rows = await tx.roomOccupancy.findMany({ where });
      if (rows.length > 0) {
        await tx.roomOccupancy.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
      }
      return rows;
    });
    for (const r of removed) setTombstone(roomId, r.operatorId, "released");
    return removed;
  }

  static async delete(id: number) {
    return db().room.delete({ where: { id } });
  }

  /**
   * Alterna is_active com a linha da sala travada (sem read-modify-write racy).
   * Ao desativar, remove os ocupantes na mesma transação (tickets intocados).
   * Retorna a sala atualizada e os ocupantes removidos; null se a sala não existe.
   */
  static async toggleActive(id: number) {
    return db().$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "rooms" WHERE id = ${id} FOR UPDATE`;
      const room = await tx.room.findUnique({ where: { id } });
      if (!room) return null;

      const updated = await tx.room.update({ where: { id }, data: { isActive: !room.isActive } });
      let removed: { operatorId: number }[] = [];
      if (!updated.isActive) {
        removed = await tx.roomOccupancy.findMany({ where: { roomId: id } });
        if (removed.length > 0) await tx.roomOccupancy.deleteMany({ where: { roomId: id } });
      }
      return { room: updated, removed };
    });
  }
}
