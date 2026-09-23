import { RoomModel } from "../models/Room.ts";
import { broadcastUpdate } from "../lib/websocket.ts";

/** Intervalo da varredura que libera ocupações expiradas. */
const SWEEP_INTERVAL_MS = 10_000;

/**
 * Libera salas de operadores que saíram sem avisar (sem heartbeat) e notifica
 * os frontends via WebSocket, para que a sala apareça livre sem recarregar a página.
 */
export class RoomOccupancySweeper {
  static async sweep(now = Date.now()) {
    const expired = await RoomModel.deleteStaleOccupancies(now);
    if (expired.length === 0) return expired;

    for (const o of expired) {
      console.log(`[RoomOccupancySweeper] room=${o.roomId} operatorId=${o.operatorId}`);
      await broadcastUpdate(null, {
        type: "room_released",
        room_id: o.roomId,
        operator_id: o.operatorId,
        forced: false,
        expired: true,
      });
    }
    await broadcastUpdate(null, { type: "rooms_updated" });
    return expired;
  }

  static start() {
    return setInterval(() => {
      this.sweep().catch((e) => console.error("❌ [RoomOccupancySweeper] Falha ao expirar ocupações:", e));
    }, SWEEP_INTERVAL_MS);
  }
}
