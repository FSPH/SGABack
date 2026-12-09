import { AUTH_AUDIT } from "../domain/auditEvents.ts";
import type { AuthCacheInvalidator, Clock, TokenService, UnitOfWork } from "./ports.ts";

/** Encerra a sessão (família do refresh apresentado). Idempotente: token ausente/desconhecido não é erro. */
export class LogoutService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly tokens: TokenService,
    private readonly cache: AuthCacheInvalidator,
    private readonly clock: Clock,
  ) {}

  async logout(refreshToken: string | undefined, ipHash: string | null): Promise<void> {
    if (!refreshToken) return;
    const { sessoes, usuarios, auditoria } = this.uow.repos;
    const registro = await sessoes.findByHash(this.tokens.hashRefreshToken(refreshToken));
    if (!registro) return;
    await sessoes.revokeFamily(registro.familyId, this.clock.now());
    this.cache.invalidateUser(registro.userId);
    const usuario = await usuarios.findByIdAny(registro.userId);
    await auditoria.record({ empresaId: usuario?.empresaId ?? null, event: AUTH_AUDIT.LOGOUT, actorUserId: registro.userId, targetUserId: registro.userId, ipHash });
  }
}
