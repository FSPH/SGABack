/**
 * Cache em memória com TTL curto e teto de entradas (a mais antiga sai primeiro). Por processo: o TTL limita a defasagem entre réplicas.
 * Cada entrada pertence a um dono (`ownerId`: usuário, empresa...) para invalidação seletiva. `getStale` devolve a entrada mesmo vencida
 * (para quem prefere o dado antigo a falhar: ex.: o gate de cobrança quando o banco está fora).
 */
export class TtlCache<V> {
  private readonly map = new Map<string, { value: V; expiresAt: number; ownerId: number }>();

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
    private readonly maxEntries = 5000,
  ) {}

  get(key: string): V | undefined {
    const hit = this.map.get(key);
    return hit && hit.expiresAt > this.now() ? hit.value : undefined;
  }

  /** A entrada mesmo que vencida (ou undefined se nunca houve / foi descartada). */
  getStale(key: string): V | undefined {
    return this.map.get(key)?.value;
  }

  set(key: string, ownerId: number, value: V): void {
    this.map.delete(key);
    if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(key, { value, expiresAt: this.now() + this.ttlMs, ownerId });
  }

  deleteOwner(ownerId: number): void {
    for (const [k, v] of this.map) if (v.ownerId === ownerId) this.map.delete(k);
  }

  clear(): void {
    this.map.clear();
  }
}
