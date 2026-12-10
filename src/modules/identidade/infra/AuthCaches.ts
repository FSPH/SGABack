import type { AuthCacheInvalidator } from "../application/ports.ts";
import type { Usuario } from "../domain/usuario.ts";
import { TtlCache } from "../../../platform/cache/TtlCache.ts";

/** Estado do usuário/sessão visto pelo provider (cache curto por `userId:sid`). */
export interface SessionState {
  readonly usuario: Usuario | null;
  readonly empresaAtiva: boolean;
  readonly sessaoAtiva: boolean;
}

const STATE_TTL_MS = 10_000;
const PERMISSIONS_TTL_MS = 60_000;

/**
 * Caches do provider local: estado (10 s) e permissões efetivas (60 s, chaveadas por `empresaId:userId:permissionsVersion`).
 * Invalidados explicitamente em toda mudança de acesso feita neste processo; o TTL curto limita a defasagem entre réplicas.
 */
export class AuthCaches implements AuthCacheInvalidator {
  readonly state: TtlCache<SessionState>;
  readonly permissions: TtlCache<ReadonlySet<string>>;

  constructor(now: () => number = Date.now) {
    this.state = new TtlCache(STATE_TTL_MS, now);
    this.permissions = new TtlCache(PERMISSIONS_TTL_MS, now);
  }

  invalidateUser(userId: number): void {
    this.state.deleteOwner(userId);
    this.permissions.deleteOwner(userId);
  }

  invalidateAll(): void {
    this.state.clear();
    this.permissions.clear();
  }
}
