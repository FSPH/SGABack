import { AUTH_AUDIT } from "../domain/auditEvents.ts";
import { passwordProblem } from "../domain/passwordPolicy.ts";
import { parseEmail } from "../domain/valueObjects.ts";
import { identidadeError } from "../domain/errors.ts";
import type { Clock, PasswordHasher, UnitOfWork } from "./ports.ts";

export type UnlockOutcome = "desbloqueado";

export type SeedOutcome = "criado" | "existente" | "senha_redefinida";

/**
 * Cria o super-admin (único usuário que pré-existe; sem empresa) a partir de e-mail e senha informados na execução — nunca há senha
 * fixa. Idempotente: se já existe, não altera nada (a senha só é redefinida com `resetPassword`). Sempre exige troca no 1º acesso.
 * Também é o caminho de DESBLOQUEIO do super-admin (não há outro super-admin nem endpoint para isso): `desbloquear` limpa o lockout,
 * sem alterar a senha, e deixa `user.unlocked` na trilha da plataforma (empresa nula) com origem "cli".
 */
export class SuperAdminSeedService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly hasher: PasswordHasher,
    private readonly clock: Clock,
  ) {}

  async seed(input: { email: unknown; password: unknown; resetPassword?: boolean }): Promise<SeedOutcome> {
    const email = parseEmail(input.email);
    const fraca = passwordProblem(input.password);
    if (fraca) throw identidadeError.invalid("WEAK_PASSWORD", fraca);
    const password = input.password as string;

    const existente = await this.uow.repos.usuarios.findSuperAdminByEmail(email);
    if (existente && !input.resetPassword) return "existente";
    const passwordHash = await this.hasher.hash(password);

    return this.uow.run(async (repos) => {
      if (existente) {
        await repos.usuarios.update(null, existente.id, { passwordHash, mustChangePassword: true, failedAttempts: 0, lockedUntil: null, bumpVersion: true });
        await repos.sessoes.revokeAllForUser(existente.id, this.clock.now());
        await repos.auditoria.record({ empresaId: null, event: AUTH_AUDIT.PASSWORD_RESET, targetUserId: existente.id, details: { origem: "seed" } });
        return "senha_redefinida" as const;
      }
      const criado = await repos.usuarios.create({
        empresaId: null, nome: "Super-admin", email, passwordHash, isSuperAdmin: true, isEmpresaAdmin: false, mustChangePassword: true,
      });
      await repos.auditoria.record({ empresaId: null, event: AUTH_AUDIT.USER_CREATED, targetUserId: criado.id, details: { origem: "seed", superAdmin: true } });
      return "criado" as const;
    });
  }

  async desbloquear(emailBruto: unknown): Promise<UnlockOutcome> {
    const email = parseEmail(emailBruto);
    const alvo = await this.uow.repos.usuarios.findSuperAdminByEmail(email);
    if (!alvo) throw identidadeError.notFound("Super-admin não encontrado");
    await this.uow.run(async (repos) => {
      await repos.usuarios.update(null, alvo.id, { failedAttempts: 0, lockedUntil: null });
      await repos.auditoria.record({ empresaId: null, event: AUTH_AUDIT.USER_UNLOCKED, targetUserId: alvo.id, details: { origem: "cli", escopo: "plataforma" } });
    });
    return "desbloqueado";
  }
}
