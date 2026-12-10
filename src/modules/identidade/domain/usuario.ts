/**
 * Usuário (agregado de identidade). Imutável: cada transição devolve uma nova instância.
 * Invariantes aqui: lockout por falhas consecutivas, desbloqueio, autenticabilidade. O super-admin tem empresaId null.
 */
export interface LockoutPolicy {
  /** Falhas consecutivas que bloqueiam a conta. */
  readonly maxFailures: number;
  /** Duração do 1º bloqueio (ms). */
  readonly lockMs: number;
  /**
   * Teto do bloqueio progressivo (ms): cada falha ALÉM do limiar (inclusive logo após um bloqueio expirar) dobra a duração
   * (lockMs, 2x, 4x...) até este teto. Só login com sucesso ou desbloqueio administrativo zera o contador.
   */
  readonly maxLockMs: number;
}

export const DEFAULT_LOCKOUT: LockoutPolicy = { maxFailures: 5, lockMs: 15 * 60_000, maxLockMs: 60 * 60_000 };

export interface UsuarioProps {
  readonly id: number;
  readonly empresaId: number | null;
  readonly nome: string;
  readonly email: string;
  readonly passwordHash: string;
  readonly isActive: boolean;
  readonly isSuperAdmin: boolean;
  readonly isEmpresaAdmin: boolean;
  readonly mustChangePassword: boolean;
  readonly lastLoginAt: Date | null;
  readonly failedAttempts: number;
  readonly lockedUntil: Date | null;
  readonly permissionsVersion: number;
  /** Papéis atribuídos (ids) e overrides individuais (chaves do catálogo). */
  readonly roleIds: readonly number[];
  readonly grants: readonly string[];
  readonly denies: readonly string[];
}

export class Usuario implements UsuarioProps {
  readonly id!: number;
  readonly empresaId!: number | null;
  readonly nome!: string;
  readonly email!: string;
  readonly passwordHash!: string;
  readonly isActive!: boolean;
  readonly isSuperAdmin!: boolean;
  readonly isEmpresaAdmin!: boolean;
  readonly mustChangePassword!: boolean;
  readonly lastLoginAt!: Date | null;
  readonly failedAttempts!: number;
  readonly lockedUntil!: Date | null;
  readonly permissionsVersion!: number;
  readonly roleIds!: readonly number[];
  readonly grants!: readonly string[];
  readonly denies!: readonly string[];

  constructor(props: UsuarioProps) {
    Object.assign(this, props);
  }

  with(patch: Partial<UsuarioProps>): Usuario {
    return new Usuario({ ...this.toProps(), ...patch });
  }

  toProps(): UsuarioProps {
    return {
      id: this.id, empresaId: this.empresaId, nome: this.nome, email: this.email, passwordHash: this.passwordHash,
      isActive: this.isActive, isSuperAdmin: this.isSuperAdmin, isEmpresaAdmin: this.isEmpresaAdmin,
      mustChangePassword: this.mustChangePassword, lastLoginAt: this.lastLoginAt, failedAttempts: this.failedAttempts,
      lockedUntil: this.lockedUntil, permissionsVersion: this.permissionsVersion, roleIds: this.roleIds,
      grants: this.grants, denies: this.denies,
    };
  }

  isLocked(now: Date): boolean {
    return this.lockedUntil !== null && this.lockedUntil.getTime() > now.getTime();
  }

  /** Pode abrir sessão agora (ativo e fora do bloqueio). */
  canAuthenticate(now: Date): boolean {
    return this.isActive && !this.isLocked(now);
  }

  /**
   * Senha errada. Ao atingir `maxFailures` bloqueia por `lockMs`; a cada falha seguinte (o contador NÃO zera quando o bloqueio expira)
   * a duração dobra até `maxLockMs` (backoff progressivo: limita a tentativa de adivinhação a ~1 por `maxLockMs`).
   * `locked` indica que ESTA falha provocou um bloqueio (auditoria).
   */
  recordFailure(now: Date, policy: LockoutPolicy = DEFAULT_LOCKOUT): { usuario: Usuario; locked: boolean } {
    const failedAttempts = this.failedAttempts + 1;
    if (failedAttempts >= policy.maxFailures) {
      const doublings = Math.min(failedAttempts - policy.maxFailures, 30);
      const duration = Math.min(policy.lockMs * 2 ** doublings, Math.max(policy.maxLockMs, policy.lockMs));
      return { usuario: this.with({ failedAttempts, lockedUntil: new Date(now.getTime() + duration) }), locked: true };
    }
    return { usuario: this.with({ failedAttempts }), locked: false };
  }

  recordSuccess(now: Date): Usuario {
    return this.with({ failedAttempts: 0, lockedUntil: null, lastLoginAt: now });
  }

  unlock(): Usuario {
    return this.with({ failedAttempts: 0, lockedUntil: null });
  }
}
