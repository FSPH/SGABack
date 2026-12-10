import { RoomModel } from "../Room.ts";
import { RoomEvents } from "../../application/RoomEvents.ts";
import { setTombstone } from "../../application/OccupancyTombstones.ts";
import { forEachEmpresa } from "../../../../platform/tenant/tenantContext.ts";

/** Intervalo da varredura que libera ocupações expiradas. */
const SWEEP_INTERVAL_MS = 10_000;

/**
 * Libera salas de operadores que saíram sem avisar (sem heartbeat ativo) e notifica
 * os frontends via WebSocket, para que a sala apareça livre sem recarregar a página.
 * Operador com senha called/in_service/paused só perde a sala após o teto absoluto sem heartbeat
 * (ver `RoomModel.deleteStaleOccupancies`). A remoção é atômica (DELETE ... RETURNING): só as linhas realmente removidas aqui geram evento.
 * Multi-tenant: `sweep` atua na empresa do contexto; `start` percorre as empresas ATIVAS (forEachEmpresa), cada uma no seu contexto, e a
 * falha de uma não interrompe as demais. (O broadcast WebSocket ainda é global: canal por empresa é da fatia 6.)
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

  /** Uma varredura por empresa ativa, cada uma no próprio contexto de tenant (erros por empresa só são logados). */
  static async sweepAllEmpresas(now = Date.now()) {
    await forEachEmpresa(
      async () => { await this.sweep(now); },
      (empresaId, e) => console.error(`❌ [RoomOccupancySweeper] Falha na empresa ${empresaId}:`, e instanceof Error ? e.message : e),
      { surface: "jobs" },
    );
  }

  static start() {
    return setInterval(() => {
      this.sweepAllEmpresas().catch((e) => console.error("❌ [RoomOccupancySweeper] Falha ao expirar ocupações:", e));
    }, SWEEP_INTERVAL_MS);
  }
}
