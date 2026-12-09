import type { Usuario } from "../domain/usuario.ts";
import type { AuthPolicy } from "./config.ts";
import type { Clock, Repos, TokenService } from "./ports.ts";

export interface SessionTokens {
  readonly accessToken: string;
  readonly accessExpiresAt: Date;
  readonly refreshToken: string;
  readonly refreshExpiresAt: Date;
}

/** Resultado de um refresh: sempre um access novo; o refresh novo só existe quando houve rotação (não na carência). */
export type RefreshResult = Pick<SessionTokens, "accessToken" | "accessExpiresAt"> & Partial<Pick<SessionTokens, "refreshToken" | "refreshExpiresAt">>;

export interface ClientInfo {
  readonly ipHash: string | null;
  readonly userAgent: string | null;
}

/** Abre/rotaciona sessões: access curto (sem permissões) + refresh opaco rotativo por família. */
export class SessionService {
  constructor(
    private readonly tokens: TokenService,
    private readonly clock: Clock,
    private readonly policy: AuthPolicy,
  ) {}

  /** Só um access novo para uma família existente (sem tocar nos refresh tokens). */
  async emitirAcesso(usuario: Usuario, familyId: string): Promise<RefreshResult> {
    const access = await this.tokens.signAccess({ sub: usuario.id, emp: usuario.empresaId, sid: familyId, ver: usuario.permissionsVersion });
    return { accessToken: access.token, accessExpiresAt: access.expiresAt };
  }

  /** Nova sessão (família nova) ou próximo elo de uma família existente (rotação). */
  async emitir(repos: Repos, usuario: Usuario, client: ClientInfo, familyId: string = this.tokens.newFamilyId()): Promise<{ tokens: SessionTokens; refreshId: number }> {
    const now = this.clock.now();
    const refresh = this.tokens.newRefreshToken();
    const refreshExpiresAt = new Date(now.getTime() + this.policy.refreshTtlMs);
    const stored = await repos.sessoes.create({
      userId: usuario.id,
      tokenHash: refresh.hash,
      familyId,
      expiresAt: refreshExpiresAt,
      ipHash: client.ipHash,
      userAgent: client.userAgent?.slice(0, 200) ?? null,
    });
    const access = await this.tokens.signAccess({ sub: usuario.id, emp: usuario.empresaId, sid: familyId, ver: usuario.permissionsVersion });
    return {
      refreshId: stored.id,
      tokens: { accessToken: access.token, accessExpiresAt: access.expiresAt, refreshToken: refresh.token, refreshExpiresAt },
    };
  }
}
