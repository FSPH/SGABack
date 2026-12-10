import { AUTH_AUDIT } from "../domain/auditEvents.ts";
import { identidadeError } from "../domain/errors.ts";
import { passwordProblem } from "../domain/passwordPolicy.ts";
import type { AuthPolicy } from "./config.ts";
import type { MeService } from "./MeService.ts";
import type { AuthCacheInvalidator, Clock, PasswordHasher, UnitOfWork } from "./ports.ts";
import type { ClientInfo, SessionService } from "./SessionService.ts";
import type { LoginResult } from "./LoginService.ts";

/**
 * Troca de senha do próprio usuário (obrigatória no 1º acesso: must_change_password). Exige a senha atual, aplica a política,
 * revoga TODAS as sessões (inclusive esta) e devolve uma sessão nova já sem a obrigação de troca.
 * Senha atual errada conta na MESMA política de lockout do login (uma sessão roubada não vira oráculo de senha); conta bloqueada
 * não troca senha. A troca bem-sucedida zera o contador.
 */
export class TrocarSenhaService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly hasher: PasswordHasher,
    private readonly sessions: SessionService,
    private readonly me: MeService,
    private readonly cache: AuthCacheInvalidator,
    private readonly clock: Clock,
    private readonly policy: AuthPolicy,
  ) {}

  async trocar(userId: number, empresaId: number | null, senhaAtual: string, novaSenha: string, client: ClientInfo): Promise<LoginResult> {
    const fraca = passwordProblem(novaSenha);
    if (fraca) throw identidadeError.invalid("WEAK_PASSWORD", fraca);

    const usuario = await this.uow.repos.usuarios.findById(empresaId, userId);
    if (!usuario || !usuario.isActive) throw identidadeError.invalidSession();
    const now = this.clock.now();
    if (usuario.isLocked(now)) throw identidadeError.invalid("WRONG_CURRENT_PASSWORD", "Senha atual incorreta");
    if (!(await this.hasher.verify(usuario.passwordHash, senhaAtual))) {
      await this.registrarFalha(userId, empresaId, client, now);
      throw identidadeError.invalid("WRONG_CURRENT_PASSWORD", "Senha atual incorreta");
    }
    if (senhaAtual === novaSenha) throw identidadeError.invalid("SAME_PASSWORD", "A nova senha deve ser diferente da atual");

    const passwordHash = await this.hasher.hash(novaSenha);
    const { atualizado, tokens } = await this.uow.run(async (repos) => {
      const atualizado = await repos.usuarios.update(empresaId, userId, { passwordHash, mustChangePassword: false, failedAttempts: 0, lockedUntil: null, bumpVersion: true });
      if (!atualizado) throw identidadeError.invalidSession();
      await repos.sessoes.revokeAllForUser(userId, now);
      const { tokens } = await this.sessions.emitir(repos, atualizado, client);
      await repos.auditoria.record({ empresaId, event: AUTH_AUDIT.PASSWORD_CHANGED, actorUserId: userId, targetUserId: userId, ipHash: client.ipHash });
      return { atualizado, tokens };
    });
    this.cache.invalidateUser(userId);
    return { tokens, me: await this.me.montar(atualizado) };
  }

  private async registrarFalha(userId: number, empresaId: number | null, client: ClientInfo, now: Date): Promise<void> {
    await this.uow.run(async (repos) => {
      const travado = await repos.usuarios.lockById(userId);
      if (!travado || travado.isLocked(now)) return;
      const r = travado.recordFailure(now, this.policy.lockout);
      await repos.usuarios.saveLoginState(r.usuario);
      await repos.auditoria.record({ empresaId, event: AUTH_AUDIT.LOGIN_FAILED, targetUserId: userId, ipHash: client.ipHash, details: { motivo: "troca_senha" } });
      if (r.locked) await repos.auditoria.record({ empresaId, event: AUTH_AUDIT.LOGIN_LOCKED, targetUserId: userId, ipHash: client.ipHash, details: { origem: "troca_senha" } });
    });
    this.cache.invalidateUser(userId);
  }
}
