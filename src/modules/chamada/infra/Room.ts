import { db } from "../../../platform/db/prisma.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";
import { assertTenantRefs } from "./tenantRefs.ts";
import { isOperatorConnected } from "./realtime/websocket.ts";
import { SettingsService } from "../application/SettingsService.ts";
import { clearTombstone, setTombstone } from "../application/OccupancyTombstones.ts";
import { getStartOfToday } from "../domain/dateUtils.ts";
import { ACTIVE_TICKET_STATUSES, occupancyGraceTtlMs } from "../domain/ticketStatus.ts";

/**
 * Ocupação válida = heartbeat autenticado recente. O `updatedAt` da ocupação guarda o
 * último heartbeat "ativo"; o TTL vem do SettingsService (`occupancy_timeout_s`) e é
 * passado como `timeoutMs`. Heartbeat com `idle: true` também renova `updatedAt` (e grava
 * `idle=true` só como informação): a liberação por ociosidade é decidida pelo cliente (`idle_timeout_s`).
 */
export type OccupantInfo = {
  operator_id: number;
  operator_name: string | null;
  claimed_at: Date;
  /** Último heartbeat (ativo ou ocioso) = updatedAt. */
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
  /** `releasedRoomIds`: salas em que o operador estava e que foram liberadas por este claim. */
  | { status: "ok"; room: RoomRow; releasedRoomIds: number[] }
  /** O operador tem senha ativa em outra sala (`roomName`) e não pode ocupar esta. */
  | { status: "already_in_other_room"; roomName: string | null }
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
    await assertTenantRefs({ unit: [data.unitId] });
    return db().room.create({ data });
  }

  static async update(id: number, data: any) {
    await assertTenantRefs({ unit: [data.unitId] });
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

  /** O operador tem senha (por padrão called/in_service/paused, de hoje) nesta sala? */
  static async hasActiveTicket(roomId: number, operatorId: number, statuses: string[] = ACTIVE_TICKET_STATUSES): Promise<boolean> {
    const found = await db().ticket.findFirst({
      where: { roomId, operatorId, status: { in: statuses }, createdAt: { gte: getStartOfToday() } },
      select: { id: true },
    });
    return !!found;
  }

  /**
   * Verdadeiro se o operador ocupa a sala E a ocupação não expirou (TTL). Quem tem senha ativa na sala
   * continua válido até o teto `occupancyGraceTtlMs` (mesma regra do sweeper).
   */
  static async isOccupant(roomId: number, operatorId: number, timeoutMs?: number): Promise<boolean> {
    const row = await db().roomOccupancy.findUnique({
      where: { roomId_operatorId: { roomId, operatorId } },
    });
    if (!row) return false;
    const ttl = timeoutMs ?? (await SettingsService.getOccupancyTimeoutMs());
    if (isOccupancyActive(row, ttl)) return true;
    if (!isOccupancyActive(row, occupancyGraceTtlMs(ttl))) return false;
    return this.hasActiveTicket(roomId, operatorId);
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
   * Sala inativa é rejeitada; operador já ocupante apenas renova. Um operador ocupa uma sala por vez:
   * ao ocupar esta, as ocupações dele em outras salas são liberadas; se ele tem senha ativa em outra
   * sala, o claim é recusado (`already_in_other_room`). `opts.allowOverMax` ignora o limite de operadores
   * (admin entra como ocupante adicional; sala inativa continua recusada).
   */
  static async claim(
    id: number,
    operatorId: number,
    operatorName?: string,
    opts: { allowOverMax?: boolean } = {}
  ): Promise<ClaimResult> {
    const timeoutMs = await SettingsService.getOccupancyTimeoutMs();

    const result = await db().$transaction(async (tx): Promise<ClaimResult> => {
      // Serializa claims do MESMO operador (duas salas ao mesmo tempo): lock da transação, liberado no commit.
      // Chave (empresa, operador): operadores de empresas diferentes nunca se serializam entre si.
      const empresaId = currentEmpresaId();
      await tx.$queryRaw`/* tenant-ok: advisory lock (empresa, operador), sem tabela */ SELECT pg_advisory_xact_lock(${empresaId}::bigint * 4294967296 + ${operatorId}::bigint)::text`;
      await tx.$queryRaw`SELECT id FROM "rooms" WHERE id = ${id} AND "empresa_operadora_id" = ${empresaId} FOR UPDATE`;

      const room = await tx.room.findUnique({ where: { id } });
      if (!room) return { status: "not_found" };
      if (!room.isActive) return { status: "inactive" };

      const max = await SettingsService.resolveMaxOperators(room);
      const occupants = await tx.roomOccupancy.findMany({ where: { roomId: id } });
      const existing = occupants.find((o) => o.operatorId === operatorId);

      const claimOtherRooms = async (): Promise<ClaimResult | number[]> => {
        const others = await tx.roomOccupancy.findMany({ where: { operatorId } });
        const otherRows = others.filter((o) => o.roomId !== id);
        if (otherRows.length === 0) return [];
        const otherRoomIds = otherRows.map((o) => o.roomId);
        const busy = await tx.ticket.findFirst({
          where: {
            operatorId,
            roomId: { in: otherRoomIds },
            status: { in: ACTIVE_TICKET_STATUSES },
            createdAt: { gte: getStartOfToday() },
          },
          select: { roomId: true },
        });
        if (busy) {
          const busyRoom = busy.roomId != null ? await tx.room.findUnique({ where: { id: busy.roomId } }) : null;
          return { status: "already_in_other_room", roomName: busyRoom?.name ?? null };
        }
        await tx.roomOccupancy.deleteMany({ where: { id: { in: otherRows.map((o) => o.id) } } });
        return otherRoomIds;
      };

      if (existing) {
        const others = await claimOtherRooms();
        if (!Array.isArray(others)) return others;
        // Renova o heartbeat (e o nome, se mudou) e zera a ociosidade
        await tx.roomOccupancy.update({
          where: { id: existing.id },
          data: { updatedAt: new Date(), idle: false, ...(operatorName ? { operatorName } : {}) },
        });
        return { status: "ok", room, releasedRoomIds: others };
      }

      // Remove ocupantes que saíram (sem heartbeat além do limite) para liberar vagas
      const stale = occupants.filter((o) => !isOccupancyActive(o, timeoutMs));
      if (stale.length > 0) {
        await tx.roomOccupancy.deleteMany({ where: { id: { in: stale.map((o) => o.id) } } });
      }

      // Reduzir max_operators abaixo da ocupação não derruba ninguém: só bloqueia novos claims
      // `allowOverMax` (só administrador, decidido pelo controller) entra como ocupante adicional sem alterar o máximo
      if (!opts.allowOverMax && occupants.length - stale.length >= max) {
        return { status: "full" };
      }

      const others = await claimOtherRooms();
      if (!Array.isArray(others)) return others;

      await tx.roomOccupancy.create({
        data: { roomId: id, operatorId, operatorName: operatorName ?? null },
      });
      return { status: "ok", room, releasedRoomIds: others };
    });

    if (result.status === "ok") clearTombstone(id, operatorId);
    return result;
  }

  /**
   * Heartbeat do operador na sala. Nunca ocupa vaga: só atualiza ocupação existente e não expirada.
   * Sempre renova `updatedAt`; `idle` só registra o estado informado pelo cliente (a liberação por
   * ociosidade é do cliente, via `idle_timeout_s`). Quem tem senha ativa na sala revive a ocupação
   * mesmo vencida pelo TTL, até o teto `occupancyGraceTtlMs`.
   * Retorna false se o operador não é (mais) ocupante.
   */
  static async touch(
    roomId: number,
    operatorId: number,
    opts: { idle?: boolean; timeoutMs?: number } = {}
  ): Promise<boolean> {
    const timeoutMs = opts.timeoutMs ?? (await SettingsService.getOccupancyTimeoutMs());
    const cutoff = new Date(Date.now() - timeoutMs);

    const data = { updatedAt: new Date(), idle: opts.idle === true };
    const { count } = await db().roomOccupancy.updateMany({
      where: { roomId, operatorId, updatedAt: { gt: cutoff } },
      data,
    });
    if (count > 0) return true;

    if (!(await this.hasActiveTicket(roomId, operatorId))) return false;
    const graceCutoff = new Date(Date.now() - occupancyGraceTtlMs(timeoutMs));
    const revived = await db().roomOccupancy.updateMany({
      where: { roomId, operatorId, updatedAt: { gt: graceCutoff } },
      data,
    });
    return revived.count > 0;
  }

  /**
   * Remove atomicamente (DELETE ... RETURNING) as ocupações sem heartbeat dentro do limite
   * e retorna exatamente as removidas — duas varreduras concorrentes nunca removem a mesma linha.
   * Ocupação de operador com senha called/in_service/paused (na sala, hoje) é preservada até o teto
   * absoluto `occupancyGraceTtlMs` sem heartbeat (os status do SQL espelham `ACTIVE_TICKET_STATUSES`), para não deixar a senha órfã; depois expira
   * mesmo assim (não trava a sala).
   */
  static async deleteStaleOccupancies(now = Date.now(), timeoutMs?: number): Promise<RemovedOccupancy[]> {
    const ttl = timeoutMs ?? (await SettingsService.getOccupancyTimeoutMs());
    const cutoff = new Date(now - ttl);
    const hardCutoff = new Date(now - occupancyGraceTtlMs(ttl));
    const startOfDay = getStartOfToday();
    const empresaId = currentEmpresaId();
    // room_occupancies não tem coluna de empresa: o escopo vem da sala (rooms.empresa_operadora_id), como no filtro "via" do Prisma.
    const rows = await db().$queryRaw<RawRemoved[]>`
      DELETE FROM "room_occupancies" AS o
      WHERE o."updatedAt" < ${cutoff}
        AND EXISTS (SELECT 1 FROM "rooms" r WHERE r."id" = o."room_id" AND r."empresa_operadora_id" = ${empresaId})
        AND (
          o."updatedAt" < ${hardCutoff}
          OR NOT EXISTS (
            SELECT 1 FROM "tickets" t
            WHERE t."room_id" = o."room_id" AND t."operator_id" = o."operator_id" AND t."empresa_operadora_id" = ${empresaId}
              AND t."status" IN ('called', 'in_service', 'paused')
              AND t."createdAt" >= ${startOfDay}
          )
        )
      RETURNING o."id", o."room_id", o."operator_id", o."operator_name", o."claimed_at", o."updatedAt", o."idle"`;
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
      await tx.$queryRaw`SELECT id FROM "rooms" WHERE id = ${id} AND "empresa_operadora_id" = ${currentEmpresaId()} FOR UPDATE`;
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
