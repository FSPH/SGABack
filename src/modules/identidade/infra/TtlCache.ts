/** Cache em memória com TTL curto e teto de entradas (a mais antiga sai primeiro). Por processo: o TTL limita a defasagem entre réplicas. */
export class TtlCache<V> {
  private readonly map = new Map<string, { value: V; expiresAt: number; userId: number }>();

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
    private readonly maxEntries = 5000,
  ) {}

  get(key: string): V | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt <= this.now()) {
      this.map.delete(key);
      return undefined;
    }
    return hit.value;
  }

  set(key: string, userId: number, value: V): void {
    if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(key, { value, expiresAt: this.now() + this.ttlMs, userId });
  }

  deleteUser(userId: number): void {
    for (const [k, v] of this.map) if (v.userId === userId) this.map.delete(k);
  }

  clear(): void {
    this.map.clear();
  }
}
