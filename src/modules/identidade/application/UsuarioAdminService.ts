import { AUTH_AUDIT } from "../domain/auditEvents.ts";
import { identidadeError } from "../domain/errors.ts";
import { passwordProblem } from "../domain/passwordPolicy.ts";
import { parseEmail } from "../domain/valueObjects.ts";
import type { Usuario } from "../domain/usuario.ts";
import { podeGerirAdmins, type Ator } from "./ator.ts";
import { assertCanGrantAdded, assertCanLiftDenies, assertKnownKeys, carregarEmpresa, contextoDeConcessao, diff, unique } from "./adminSupport.ts";
import { usuarioDto, type UsuarioDto } from "./dto.ts";
import type { PermissaoEfetivaService } from "./PermissaoEfetivaService.ts";
import type { AuthCacheInvalidator, Clock, PasswordHasher, PermissionCatalogPort, Repos, UnitOfWork, UsuarioListQuery } from "./ports.ts";

export interface CriarUsuarioInput {
  nome: string;
  email: string;
  senhaInicial: string;
  isEmpresaAdmin?: boolean;
  roleIds?: number[];
  grants?: string[];
  denies?: string[];
}

export interface AtualizarUsuarioInput {
  nome?: string;
  email?: string;
  isEmpresaAdmin?: boolean;
  roleIds?: number[];
  grants?: string[];
  denies?: string[];
}

const NOME_MAX = 120;

function validarNome(nome: unknown): string {
  const limpo = typeof nome === "string" ? nome.trim() : "";
  if (limpo.length < 2 || limpo.length > NOME_MAX) throw identidadeError.validation("Nome inválido");
  return limpo;
}

/**
 * Administração de usuários DE UMA EMPRESA (empresaId sempre explícito: do token no escopo da empresa, do path no da plataforma).
 * Regras: sem mover usuário entre empresas; ator só concede o que tem (e dentro do teto); só administrador mexe em administradores;
 * ninguém altera o próprio acesso nem se desativa; o último administrador ativo é protegido (409, sob lock transacional);
 * desativar/redefinir senha revoga as sessões. Outra empresa => 404 (nunca revela a existência).
 * Agir sobre OUTRO usuário (atualizar, inclusive e-mail; desativar; ativar; desbloquear; redefinir senha) exige que as permissões
 * EFETIVAS do alvo estejam contidas nas do ator, ou que o ator seja administrador/super-admin (senão redefinir a senha de quem tem mais
 * permissões seria tomar a conta dele). Conceder: papéis/grants adicionados E denies removidos precisam ser possuídos pelo ator.
 */
export class UsuarioAdminService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly hasher: PasswordHasher,
    private readonly catalog: PermissionCatalogPort,
    private readonly cache: AuthCacheInvalidator,
    private readonly clock: Clock,
    private readonly efetivas: PermissaoEfetivaService,
  ) {}

  private dto(u: Usuario): UsuarioDto {
    return usuarioDto(u, this.clock.now());
  }

  private async carregar(repos: Repos, empresaId: number, id: number): Promise<Usuario> {
    const alvo = await repos.usuarios.findById(empresaId, id);
    if (!alvo) throw identidadeError.notFound("Usuário não encontrado");
    return alvo;
  }

  /** Ator pode agir sobre este usuário? (si mesmo sempre; admin/super-admin sempre; senão: não-admin e alvo ⊆ ator). */
  private async exigirPodeGerir(repos: Repos, ator: Ator, alvo: Usuario): Promise<void> {
    if (ator.userId === alvo.id || podeGerirAdmins(ator)) return;
    if (alvo.isEmpresaAdmin) throw identidadeError.forbidden("Apenas um administrador pode gerir administradores", "ADMIN_ONLY");
    const efetivas = await this.efetivas.calcular(alvo, repos);
    const excedente = [...efetivas].filter((k) => !ator.permissions.has(k)).sort();
    if (excedente.length > 0) {
      throw identidadeError.forbidden(`Você não pode gerir um usuário com permissões que não possui: ${excedente.join(", ")}`, "PRIVILEGE_ESCALATION");
    }
  }

  async listar(empresaId: number, query: UsuarioListQuery): Promise<{ items: UsuarioDto[]; total: number }> {
    const { items, total } = await this.uow.repos.usuarios.listByEmpresa(empresaId, query);
    return { items: items.map((u) => this.dto(u)), total };
  }

  async obter(empresaId: number, id: number): Promise<UsuarioDto> {
    return this.dto(await this.carregar(this.uow.repos, empresaId, id));
  }

  /** Valida papéis/grants/denies NOVOS contra o ator e o teto (antes de qualquer escrita). */
  private async validarAcesso(
    repos: Repos, ator: Ator, empresaId: number, atual: Usuario | null,
    next: { roleIds?: number[]; grants?: string[]; denies?: string[] },
  ): Promise<void> {
    const empresa = await carregarEmpresa(repos, empresaId);
    const ctx = contextoDeConcessao(this.catalog, empresa, ator);
    if (next.roleIds) {
      const roles = await repos.roles.findByIds(empresaId, next.roleIds, { lock: "share" });
      if (roles.length !== next.roleIds.length) throw identidadeError.invalid("UNKNOWN_ROLE", "Papel inexistente nesta empresa");
      const { added } = diff(next.roleIds, atual?.roleIds ?? []);
      for (const r of roles.filter((x) => added.includes(x.id))) assertCanGrantAdded(r.permissoes, ctx);
    }
    if (next.grants) assertCanGrantAdded(diff(next.grants, atual?.grants ?? []).added, ctx);
    if (next.denies) {
      assertKnownKeys(next.denies, this.catalog);
      assertCanLiftDenies(diff(next.denies, atual?.denies ?? []).removed, ctx, this.catalog);
    }
    const grants = next.grants ?? atual?.grants ?? [];
    const conflito = (next.denies ?? atual?.denies ?? []).filter((d) => grants.includes(d));
    if (conflito.length > 0) throw identidadeError.invalid("GRANT_DENY_CONFLICT", `Permissão concedida e negada ao mesmo tempo: ${conflito.join(", ")}`);
  }

  async criar(ator: Ator, empresaId: number, input: CriarUsuarioInput): Promise<UsuarioDto> {
    const nome = validarNome(input.nome);
    const email = parseEmail(input.email);
    const fraca = passwordProblem(input.senhaInicial);
    if (fraca) throw identidadeError.invalid("WEAK_PASSWORD", fraca);
    const isEmpresaAdmin = input.isEmpresaAdmin === true;
    if (isEmpresaAdmin && !podeGerirAdmins(ator)) {
      throw identidadeError.forbidden("Apenas um administrador pode gerir administradores", "ADMIN_ONLY");
    }
    const next = { roleIds: unique(input.roleIds), grants: unique(input.grants), denies: unique(input.denies) };
    const passwordHash = await this.hasher.hash(input.senhaInicial);

    const criado = await this.uow.run(async (repos) => {
      await this.validarAcesso(repos, ator, empresaId, null, next);
      const usuario = await repos.usuarios.create({ empresaId, nome, email, passwordHash, isEmpresaAdmin, mustChangePassword: true });
      await repos.usuarios.replaceRoles(empresaId, usuario.id, next.roleIds, ator.userId);
      await repos.usuarios.replaceOverrides(empresaId, usuario.id, next.grants, next.denies, ator.userId);
      await repos.auditoria.record({
        empresaId, event: AUTH_AUDIT.USER_CREATED, actorUserId: ator.userId, targetUserId: usuario.id,
        details: { isEmpresaAdmin, roleIds: next.roleIds, grants: next.grants, denies: next.denies },
      });
      return (await repos.usuarios.findById(empresaId, usuario.id)) ?? usuario;
    });
    return this.dto(criado);
  }

  async atualizar(ator: Ator, empresaId: number, id: number, input: AtualizarUsuarioInput): Promise<UsuarioDto> {
    const mudaAcesso = input.roleIds !== undefined || input.grants !== undefined || input.denies !== undefined || input.isEmpresaAdmin !== undefined;
    if (mudaAcesso && ator.userId === id) {
      throw identidadeError.conflict("SELF_MODIFICATION", "Você não pode alterar o próprio acesso");
    }
    const nome = input.nome === undefined ? undefined : validarNome(input.nome);
    const email = input.email === undefined ? undefined : parseEmail(input.email);

    const atualizado = await this.uow.run(async (repos) => {
      const alvo = await this.carregar(repos, empresaId, id);
      await this.exigirPodeGerir(repos, ator, alvo);
      if (input.isEmpresaAdmin !== undefined && input.isEmpresaAdmin !== alvo.isEmpresaAdmin && !podeGerirAdmins(ator)) {
        throw identidadeError.forbidden("Apenas um administrador pode gerir administradores", "ADMIN_ONLY");
      }
      const next = { roleIds: input.roleIds && unique(input.roleIds), grants: input.grants && unique(input.grants), denies: input.denies && unique(input.denies) };
      await this.validarAcesso(repos, ator, empresaId, alvo, next);

      const rebaixa = alvo.isEmpresaAdmin && input.isEmpresaAdmin === false;
      if (rebaixa && alvo.isActive) await this.exigirOutroAdminAtivo(repos, empresaId, id);

      await repos.usuarios.update(empresaId, id, { nome, email, isEmpresaAdmin: input.isEmpresaAdmin, bumpVersion: mudaAcesso });
      if (next.roleIds) await repos.usuarios.replaceRoles(empresaId, id, next.roleIds, ator.userId);
      if (next.grants || next.denies) {
        await repos.usuarios.replaceOverrides(empresaId, id, next.grants ?? alvo.grants, next.denies ?? alvo.denies, ator.userId);
      }
      await repos.auditoria.record({
        empresaId, event: mudaAcesso ? AUTH_AUDIT.USER_PERMISSIONS_CHANGED : AUTH_AUDIT.USER_UPDATED, actorUserId: ator.userId, targetUserId: id,
        details: {
          nome: nome !== undefined, email: email !== undefined,
          isEmpresaAdmin: input.isEmpresaAdmin,
          roleIds: next.roleIds && diff(next.roleIds, alvo.roleIds),
          grants: next.grants && diff(next.grants, alvo.grants),
          denies: next.denies && diff(next.denies, alvo.denies),
        },
      });
      return (await repos.usuarios.findById(empresaId, id))!;
    });
    this.cache.invalidateUser(id);
    return this.dto(atualizado);
  }

  /** Dentro da transação: trava os admins ativos e garante que existe OUTRO além do alvo. */
  private async exigirOutroAdminAtivo(repos: Repos, empresaId: number, alvoId: number): Promise<void> {
    const admins = await repos.usuarios.lockActiveAdmins(empresaId);
    if (!admins.some((a) => a !== alvoId)) {
      throw identidadeError.conflict("LAST_ADMIN", "A empresa precisa de ao menos um administrador ativo");
    }
  }

  async desativar(ator: Ator, empresaId: number, id: number): Promise<UsuarioDto> {
    if (ator.userId === id) throw identidadeError.conflict("SELF_DEACTIVATION", "Você não pode desativar a própria conta");
    const resultado = await this.uow.run(async (repos) => {
      const alvo = await this.carregar(repos, empresaId, id);
      await this.exigirPodeGerir(repos, ator, alvo);
      if (!alvo.isActive) return alvo;
      if (alvo.isEmpresaAdmin) await this.exigirOutroAdminAtivo(repos, empresaId, id);
      await repos.usuarios.update(empresaId, id, { isActive: false, bumpVersion: true });
      await repos.sessoes.revokeAllForUser(id, this.clock.now());
      await repos.auditoria.record({ empresaId, event: AUTH_AUDIT.USER_DEACTIVATED, actorUserId: ator.userId, targetUserId: id });
      return (await repos.usuarios.findById(empresaId, id))!;
    });
    this.cache.invalidateUser(id);
    return this.dto(resultado);
  }

  async ativar(ator: Ator, empresaId: number, id: number): Promise<UsuarioDto> {
    const resultado = await this.uow.run(async (repos) => {
      const alvo = await this.carregar(repos, empresaId, id);
      await this.exigirPodeGerir(repos, ator, alvo);
      if (alvo.isActive) return alvo;
      await repos.usuarios.update(empresaId, id, { isActive: true, bumpVersion: true });
      await repos.auditoria.record({ empresaId, event: AUTH_AUDIT.USER_ACTIVATED, actorUserId: ator.userId, targetUserId: id });
      return (await repos.usuarios.findById(empresaId, id))!;
    });
    this.cache.invalidateUser(id);
    return this.dto(resultado);
  }

  async desbloquear(ator: Ator, empresaId: number, id: number): Promise<UsuarioDto> {
    const resultado = await this.uow.run(async (repos) => {
      const alvo = await this.carregar(repos, empresaId, id);
      await this.exigirPodeGerir(repos, ator, alvo);
      await repos.usuarios.update(empresaId, id, { failedAttempts: 0, lockedUntil: null });
      await repos.auditoria.record({ empresaId, event: AUTH_AUDIT.USER_UNLOCKED, actorUserId: ator.userId, targetUserId: id });
      return (await repos.usuarios.findById(empresaId, id))!;
    });
    this.cache.invalidateUser(id);
    return this.dto(resultado);
  }

  /** Redefinição administrativa: nova senha provisória, troca obrigatória no próximo acesso, todas as sessões revogadas. */
  async redefinirSenha(ator: Ator, empresaId: number, id: number, novaSenha: string): Promise<UsuarioDto> {
    if (ator.userId === id) throw identidadeError.conflict("SELF_MODIFICATION", "Use a troca de senha da sua conta");
    const fraca = passwordProblem(novaSenha);
    if (fraca) throw identidadeError.invalid("WEAK_PASSWORD", fraca);
    const passwordHash = await this.hasher.hash(novaSenha);
    const resultado = await this.uow.run(async (repos) => {
      const alvo = await this.carregar(repos, empresaId, id);
      await this.exigirPodeGerir(repos, ator, alvo);
      await repos.usuarios.update(empresaId, id, { passwordHash, mustChangePassword: true, failedAttempts: 0, lockedUntil: null, bumpVersion: true });
      await repos.sessoes.revokeAllForUser(id, this.clock.now());
      await repos.auditoria.record({ empresaId, event: AUTH_AUDIT.PASSWORD_RESET, actorUserId: ator.userId, targetUserId: id });
      return (await repos.usuarios.findById(empresaId, id))!;
    });
    this.cache.invalidateUser(id);
    return this.dto(resultado);
  }
}
