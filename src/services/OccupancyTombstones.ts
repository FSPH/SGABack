/**
 * "Lápides" em memória de ocupações removidas pelo admin ou pelo sweeper, para que o
 * próximo heartbeat do operador informe o motivo real da perda da vaga.
 * Chave roomId:operatorId, TTL de 5 min. É best-effort (perde-se no restart; o heartbeat
 * então cai no motivo padrão 'expired').
 */
export type TombstoneReason = "released" | "expired";

const TTL_MS = 5 * 60_000;
const MAX_ENTRIES = 5_000;

const tombstones = new Map<string, { reason: TombstoneReason; at: number }>();

const key = (roomId: number, operatorId: number) => `${roomId}:${operatorId}`;

function purge(now: number) {
  for (const [k, v] of tombstones) {
    if (now - v.at >= TTL_MS) tombstones.delete(k);
  }
}

export function setTombstone(roomId: number, operatorId: number, reason: TombstoneReason, now = Date.now()) {
  if (tombstones.size >= MAX_ENTRIES) purge(now);
  tombstones.set(key(roomId, operatorId), { reason, at: now });
}

export function getTombstone(roomId: number, operatorId: number, now = Date.now()) {
  const k = key(roomId, operatorId);
  const t = tombstones.get(k);
  if (!t) return null;
  if (now - t.at >= TTL_MS) {
    tombstones.delete(k);
    return null;
  }
  return t;
}

export function clearTombstone(roomId: number, operatorId: number) {
  tombstones.delete(key(roomId, operatorId));
}

export function clearAllTombstones() {
  tombstones.clear();
}
