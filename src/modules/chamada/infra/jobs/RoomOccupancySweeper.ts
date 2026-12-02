import { RoomModel } from "../Room.ts";
import { RoomEvents } from "../../application/RoomEvents.ts";
import { setTombstone } from "../../application/OccupancyTombstones.ts";

/** Intervalo da varredura que libera ocupações expiradas. */
const SWEEP_INTERVAL_MS = 10_000;

/**
 * Libera salas de operadores que saíram sem avisar (sem heartbeat ativo) e notifica
 * os frontends via WebSocket, para que a sala apareça livre sem recarregar a página.
 * Operador com senha called/in_service/paused só perde a sala após o teto absoluto sem heartbeat
 * (ver `RoomModel.deleteStaleOccupancies`). A remoção é atômica (DELETE ... RETURNING): só as linhas realmente removidas aqui geram evento.
 */
export class RoomOccupancySweeper {
  static async sweep(now = Date.now()) {
    const expired = await RoomModel.deleteStaleOccupancies(now);
    if (expired.length === 0) return expired;

    try {
      for (const o of expired) {
        // Uma falha ao notificar uma sala não pode descartar os eventos das demais
        try {
          console.log(`[RoomOccupancySweeper] room=${o.roomId} operatorId=${o.operatorId}`);
          setTombstone(o.roomId, o.operatorId, "expired", now);
          await RoomEvents.released(o.roomId, o.operatorId, { forced: false, expired: true });
        } catch (e) {
          console.error(`❌ [RoomOccupancySweeper] Falha ao notificar room=${o.roomId} operatorId=${o.operatorId}:`, e);
        }
      }
    } finally {
      await RoomEvents.roomsUpdated();
    }
    return expired;
  }

  static start() {
    return setInterval(() => {
      this.sweep().catch((e) => console.error("❌ [RoomOccupancySweeper] Falha ao expirar ocupações:", e));
    }, SWEEP_INTERVAL_MS);
  }
}
