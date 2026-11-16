/** Senhas sob responsabilidade do operador na sala. */
export const ACTIVE_TICKET_STATUSES = ["called", "in_service", "paused"];

/** Teto absoluto sem heartbeat em que a sala de quem tem senha ativa é preservada (sweeper, touch e isOccupant). */
export const ACTIVE_TICKET_GRACE_MS = 30 * 60_000;

/** TTL máximo (ms) de uma ocupação com senha ativa: nunca menor que o TTL normal. */
export function occupancyGraceTtlMs(ttlMs: number): number {
  return Math.max(ttlMs, ACTIVE_TICKET_GRACE_MS);
}
