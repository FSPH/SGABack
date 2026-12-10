import { AUTH_AUDIT } from "../domain/auditEvents.ts";
import { identidadeError } from "../domain/errors.ts";
import type { Usuario } from "../domain/usuario.ts";
import type { AuthPolicy } from "./config.ts";
import type { AuthCacheInvalidator, Clock, RefreshTokenRecord, TokenService, UnitOfWork } from "./ports.ts";
import type { ClientInfo, RefreshResult, SessionService } from "./SessionService.ts";

/**
 * Refresh rotativo: cada refresh é de uso único e gera o próximo elo da MESMA família.
 *  - Reapresentar um refresh já rotacionado DENTRO da janela de carência (`policy.refreshGraceMs`, padrão 10 s) e cujo sucessor ainda
 *    está ativo é a corrida legítima (duas abas/requisições): devolve só um access novo (sem novo refresh, sem revogar nada) e audita
 *    `refresh.grace`. O cliente legítimo já recebeu o refresh novo da outra requisição.
 *  - Fora da janela, ou com o sucessor já revogado/rotacionado (logout, desativação, nova rotação), é reuso (roubo): revoga a família
 *    inteira, audita `refresh.reuse` e responde 401 genérico.
 */
export class RefreshService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly tokens: TokenService,
    private readonly sessions: SessionService,
    private readonly cache: AuthCacheInvalidator,
    private readonly clock: Clock,
    private readonly policy: AuthPolicy,
  ) {}

  async refresh(refreshToken: string, client: ClientInfo): Promise<RefreshResult> {
    const now = this.clock.now();
    const registro = await this.uow.repos.sessoes.findByHash(this.tokens.hashRefreshToken(refreshToken));
    if (!registro) throw identidadeError.invalidSession();

    const usuario = await this.uow.repos.usuarios.findByIdAny(registro.userId);
    const empresa = usuario?.empresaId == null ? null : await this.uow.repos.empresas.findById(usuario.empresaId);
    const usuarioOk = !!usuario && usuario.canAuthenticate(now) && (usuario.empresaId === null || !!empresa?.isActive);

    if (registro.revokedAt !== null) return this.reapresentado(registro, usuario, usuarioOk, client, now);
    if (registro.expiresAt.getTime() <= now.getTime() || !usuarioOk || !usuario) throw identidadeError.invalidSession();

    const novos = await this.uow.run(async (repos) => {
      if (!(await repos.sessoes.claim(registro.id, now))) return null;
      const { tokens, refreshId } = await this.sessions.emitir(repos, usuario, client, registro.familyId);
      await repos.sessoes.linkReplacement(registro.id, refreshId);
      return tokens;
    });
    if (novos) return novos;

    // Perdeu a corrida: outra requisição consumiu o mesmo refresh (o claim só retorna depois do commit dela). Reavalia o registro.
    const atual = (await this.uow.repos.sessoes.findById(registro.id)) ?? registro;
    return this.reapresentado(atual, usuario, true, client, now);
  }

  /** Refresh já usado/revogado: carência (corrida legítima) ou reuso (revoga a família). */
  private async reapresentado(registro: RefreshTokenRecord, usuario: Usuario | null, usuarioOk: boolean, client: ClientInfo, now: Date): Promise<RefreshResult> {
    if (usuario && usuarioOk && (await this.dentroDaCarencia(registro, now))) {
      await this.uow.repos.auditoria.record({
        empresaId: usuario.empresaId, event: AUTH_AUDIT.REFRESH_GRACE, targetUserId: usuario.id, ipHash: client.ipHash,
      });
      return this.sessions.emitirAcesso(usuario, registro.familyId);
    }
    await this.uow.repos.sessoes.revokeFamily(registro.familyId, now);
    await this.uow.repos.auditoria.record({
      empresaId: usuario?.empresaId ?? null,
      event: AUTH_AUDIT.REFRESH_REUSE, targetUserId: registro.userId, ipHash: client.ipHash,
    });
    this.cache.invalidateUser(registro.userId);
    throw identidadeError.invalidSession();
  }

  private async dentroDaCarencia(registro: RefreshTokenRecord, now: Date): Promise<boolean> {
    if (this.policy.refreshGraceMs <= 0 || registro.revokedAt === null || registro.replacedById === null) return false;
    if (now.getTime() - registro.revokedAt.getTime() > this.policy.refreshGraceMs) return false;
    const sucessor = await this.uow.repos.sessoes.findById(registro.replacedById);
    return !!sucessor && sucessor.familyId === registro.familyId && sucessor.revokedAt === null && sucessor.expiresAt.getTime() > now.getTime();
  }
}
