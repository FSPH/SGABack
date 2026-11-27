import { RoomModel } from "../infra/Room.ts";
import { broadcastUpdate } from "../infra/realtime/websocket.ts";

export type ReleaseFlags = {
  forced?: boolean;
  expired?: boolean;
  by_admin_id?: number | null;
  reason?: string;
};

/**
 * Publicador de eventos WebSocket de ocupação. Centraliza o envelope
 * `{type, room_id, ts, ...}` e o estado completo da sala (occupants/occupied_count/max_operators),
 * para o cliente aplicar sem refetch. `rooms_updated` segue como fallback (chamado por quem emite).
 */
export class RoomEvents {
  private static async state(roomId: number) {
    const state = await RoomModel.getOccupancyState(roomId);
    return state
      ? { occupants: state.occupants, occupied_count: state.occupied_count, max_operators: state.max_operators }
      : { occupants: [], occupied_count: 0, max_operators: null };
  }

  static async claimed(roomId: number, operatorId: number) {
    await broadcastUpdate(null, {
      type: "room_claimed",
      room_id: roomId,
      ts: new Date().toISOString(),
      operator_id: operatorId,
      ...(await this.state(roomId)),
    });
  }

  static async released(roomId: number, operatorId: number, flags: ReleaseFlags = {}) {
    await broadcastUpdate(null, {
      type: "room_released",
      room_id: roomId,
      ts: new Date().toISOString(),
      operator_id: operatorId,
      forced: flags.forced ?? false,
      expired: flags.expired ?? false,
      by_admin_id: flags.by_admin_id ?? null,
      ...(flags.reason ? { reason: flags.reason } : {}),
      ...(await this.state(roomId)),
    });
  }

  /** Mudança de is_active/max_operators. */
  static async roomState(roomId: number) {
    const state = await RoomModel.getOccupancyState(roomId);
    if (!state) return;
    await broadcastUpdate(null, {
      type: "room_state",
      room_id: roomId,
      ts: new Date().toISOString(),
      is_active: state.is_active,
      max_operators: state.max_operators,
      max_operators_override: state.max_operators_override,
      occupants: state.occupants,
      occupied_count: state.occupied_count,
    });
  }

  static async roomsUpdated() {
    await broadcastUpdate(null, { type: "rooms_updated" });
  }
}
