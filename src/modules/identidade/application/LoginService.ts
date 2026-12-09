import { AUTH_AUDIT } from "../domain/auditEvents.ts";
import { identidadeError } from "../domain/errors.ts";
import { DEFAULT_SLUG, normalizeEmail, normalizeSlug } from "../domain/valueObjects.ts";
import type { Usuario } from "../domain/usuario.ts";
import type { MeDto } from "./dto.ts";
import type { AuthPolicy } from "./config.ts";
import type { MeService } from "./MeService.ts";
import type { AuthCacheInvalidator, Clock, PasswordHasher, UnitOfWork } from "./ports.ts";
import type { ClientInfo, SessionService, SessionTokens } from "./SessionService.ts";

export type LoginScope = { kind: "empresa"; slug?: string } | { kind: "plataforma" };

export interface LoginInput extends ClientInfo {
  readonly scope: LoginScope;
  readonly email: unknown;
  readonly senha: string;
}

export interface LoginResult {
  readonly tokens: SessionTokens;
  readonly me: MeDto;
}

/**
 * Login por slug da empresa (padrão 'padrao') + e-mail + senha, ou pela rota de plataforma (super-admin).
 * Usuário inexistente, senha errada, bloqueado, inativo e empresa inativa produzem a MESMA resposta (invalidCredentials) e o mesmo
 * custo: a senha é sempre verificada (contra um hash descartável quando não há usuário) e cada ramo faz uma gravação de auditoria.
 */
export class LoginService {
  private dummyHash: Promise<string> | null = null;

  constructor(
    private readonly uow: UnitOfWork,
    private readonly hasher: PasswordHasher,
    private readonly sessions: SessionService,
    private readonly me: MeService,
    private readonly cache: AuthCacheInvalidator,
    private readonly clock: Clock,
    private readonly policy: AuthPolicy,
  ) {}

  private hashDescartavel(): Promise<string> {
    return (this.dummyHash ??= this.hasher.hash(`dummy-${Math.random().toString(36)}-${Date.now()}`));
  }

  private async localizar(scope: LoginScope, rawEmail: unknown): Promise<{ usuario: Usuario | null; empresaId: number | null }> {
    const email = normalizeEmail(rawEmail);
    const { usuarios, empresas } = this.uow.repos;
    if (!email) return { usuario: null, empresaId: null };
    if (scope.kind === "plataforma") return { usuario: await usuarios.findSuperAdminByEmail(email), empresaId: null };
    const slug = normalizeSlug(scope.slug ?? DEFAULT_SLUG);
    const empresa = slug ? await empresas.findBySlug(slug) : null;
    if (!empresa || !empresa.isActive) return { usuario: null, empresaId: empresa?.id ?? null };
    return { usuario: await usuarios.findByEmail(empresa.id, email), empresaId: empresa.id };
  }

  async login(input: LoginInput): Promise<LoginResult> {
    const { usuario, empresaId } = await this.localizar(input.scope, input.email);
    const senhaConfere = await this.hasher.verify(usuario?.passwordHash ?? (await this.hashDescartavel()), input.senha);
    const now = this.clock.now();

    if (!usuario || !senhaConfere) {
      await this.registrarFalha(usuario, empresaId, input, usuario ? "senha_incorreta" : "desconhecido");
      throw identidadeError.invalidCredentials();
    }
    if (!usuario.canAuthenticate(now)) {
      await this.uow.repos.auditoria.record({
        empresaId, event: AUTH_AUDIT.LOGIN_FAILED, targetUserId: usuario.id, ipHash: input.ipHash,
        details: { motivo: usuario.isActive ? "bloqueado" : "inativo", escopo: input.scope.kind },
      });
      throw identidadeError.invalidCredentials();
    }

    const tokens = await this.uow.run(async (repos) => {
      const travado = await repos.usuarios.lockById(usuario.id);
      if (!travado || !travado.canAuthenticate(now)) return null;
      const ok = travado.recordSuccess(now);
      await repos.usuarios.saveLoginState(ok);
      const { tokens } = await this.sessions.emitir(repos, ok, input);
      await repos.auditoria.record({ empresaId, event: AUTH_AUDIT.LOGIN_OK, actorUserId: usuario.id, targetUserId: usuario.id, ipHash: input.ipHash });
      return tokens;
    });
    if (!tokens) throw identidadeError.invalidCredentials();

    this.cache.invalidateUser(usuario.id);
    return { tokens, me: await this.me.montar(usuario.with({ failedAttempts: 0, lockedUntil: null })) };
  }

  private async registrarFalha(usuario: Usuario | null, empresaId: number | null, client: ClientInfo & { scope: LoginScope }, motivo: string): Promise<void> {
    const now = this.clock.now();
    await this.uow.run(async (repos) => {
      const escopo = client.scope.kind;
      let bloqueou = false;
      let bloqueio: Date | null = null;
      if (usuario) {
        const travado = await repos.usuarios.lockById(usuario.id);
        if (travado && !travado.isLocked(now)) {
          const r = travado.recordFailure(now, this.policy.lockout);
          await repos.usuarios.saveLoginState(r.usuario);
          bloqueou = r.locked;
          bloqueio = r.usuario.lockedUntil;
        }
      }
      await repos.auditoria.record({
        empresaId, event: AUTH_AUDIT.LOGIN_FAILED, targetUserId: usuario?.id ?? null, ipHash: client.ipHash, details: { motivo, escopo },
      });
      if (bloqueou) {
        await repos.auditoria.record({
          empresaId, event: AUTH_AUDIT.LOGIN_LOCKED, targetUserId: usuario!.id, ipHash: client.ipHash,
          details: { escopo, lockedUntil: bloqueio?.toISOString() ?? null },
        });
      }
    });
  }
}
