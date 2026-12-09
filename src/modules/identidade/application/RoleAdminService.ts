import { AUTH_AUDIT } from "../domain/auditEvents.ts";
import { identidadeError } from "../domain/errors.ts";
import type { Ator } from "./ator.ts";
import { assertCanGrantAdded, carregarEmpresa, contextoDeConcessao, diff, unique } from "./adminSupport.ts";
import { roleDto, type RoleDto } from "./dto.ts";
import type { AuthCacheInvalidator, PermissionCatalogPort, Repos, RoleRecord, UnitOfWork } from "./ports.ts";

export interface CriarRoleInput {
  nome: string;
  descricao?: string | null;
  permissoes: string[];
}

export interface AtualizarRoleInput {
  nome?: string;
  descricao?: string | null;
  permissoes?: string[];
}

function validarNome(nome: unknown): string {
  const limpo = typeof nome === "string" ? nome.trim() : "";
  if (limpo.length < 2 || limpo.length > 60) throw identidadeError.validation("Nome do papel inválido (2 a 60 caracteres)");
  return limpo;
}

/**
 * Papéis POR EMPRESA com permissões granulares, criados por tela/API (não há papéis semente). Só concede o que o ator tem e está no
 * teto da empresa; excluir papel em uso => 409; mudança de permissões invalida os tokens dos usuários do papel. Outra empresa => 404.
 */
export class RoleAdminService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly catalog: PermissionCatalogPort,
    private readonly cache: AuthCacheInvalidator,
  ) {}

  async listar(empresaId: number): Promise<RoleDto[]> {
    return (await this.uow.repos.roles.list(empresaId)).map(roleDto);
  }

  private async carregar(repos: Repos, empresaId: number, id: number): Promise<RoleRecord> {
    const role = await repos.roles.findById(empresaId, id);
    if (!role) throw identidadeError.notFound("Papel não encontrado");
    return role;
  }

  async obter(empresaId: number, id: number): Promise<RoleDto> {
    return roleDto(await this.carregar(this.uow.repos, empresaId, id));
  }

  async criar(ator: Ator, empresaId: number, input: CriarRoleInput): Promise<RoleDto> {
    const nome = validarNome(input.nome);
    const permissoes = unique(input.permissoes);
    return this.uow.run(async (repos) => {
      const empresa = await carregarEmpresa(repos, empresaId);
      assertCanGrantAdded(permissoes, contextoDeConcessao(this.catalog, empresa, ator));
      const role = await repos.roles.create(empresaId, { nome, descricao: input.descricao?.trim() || null, permissoes });
      await repos.auditoria.record({ empresaId, event: AUTH_AUDIT.ROLE_CREATED, actorUserId: ator.userId, details: { roleId: role.id, nome, permissoes } });
      return roleDto(role);
    });
  }

  async atualizar(ator: Ator, empresaId: number, id: number, input: AtualizarRoleInput): Promise<RoleDto> {
    const nome = input.nome === undefined ? undefined : validarNome(input.nome);
    const resultado = await this.uow.run(async (repos) => {
      const atual = await this.carregar(repos, empresaId, id);
      const permissoes = input.permissoes && unique(input.permissoes);
      const mudancas = permissoes ? diff(permissoes, atual.permissoes) : { added: [], removed: [] };
      if (permissoes) {
        const empresa = await carregarEmpresa(repos, empresaId);
        assertCanGrantAdded(mudancas.added, contextoDeConcessao(this.catalog, empresa, ator));
      }
      const role = await repos.roles.update(empresaId, id, {
        nome,
        descricao: input.descricao === undefined ? undefined : input.descricao?.trim() || null,
        permissoes,
      });
      if (!role) throw identidadeError.notFound("Papel não encontrado");
      if (permissoes && (mudancas.added.length > 0 || mudancas.removed.length > 0)) {
        await repos.usuarios.bumpVersionByRole(empresaId, id);
      }
      await repos.auditoria.record({
        empresaId, event: AUTH_AUDIT.ROLE_UPDATED, actorUserId: ator.userId,
        details: { roleId: id, nome: nome !== undefined, permissoes: mudancas },
      });
      return role;
    });
    this.cache.invalidateAll();
    return roleDto(resultado);
  }

  async excluir(ator: Ator, empresaId: number, id: number): Promise<void> {
    await this.uow.run(async (repos) => {
      // FOR UPDATE do papel: serializa com atribuições concorrentes (que travam o papel FOR SHARE) e torna a checagem de uso definitiva.
      const role = await repos.roles.lockById(empresaId, id);
      if (!role) throw identidadeError.notFound("Papel não encontrado");
      if ((await repos.roles.countUsers(empresaId, id)) > 0) {
        throw identidadeError.conflict("ROLE_IN_USE", "Papel em uso por usuários: remova-o dos usuários antes de excluir");
      }
      // Defesa em profundidade: user_roles cai em cascata; se algum vínculo escapasse, os afetados perdem o token (ver muda).
      await repos.usuarios.bumpVersionByRole(empresaId, id);
      await repos.roles.delete(empresaId, id);
      await repos.auditoria.record({ empresaId, event: AUTH_AUDIT.ROLE_DELETED, actorUserId: ator.userId, details: { roleId: id, nome: role.nome } });
    });
  }

  /** Cópia editável de um papel; o ator precisa poder conceder tudo o que o original contém. */
  async clonar(ator: Ator, empresaId: number, id: number, nome?: string): Promise<RoleDto> {
    return this.uow.run(async (repos) => {
      const origem = await this.carregar(repos, empresaId, id);
      const empresa = await carregarEmpresa(repos, empresaId);
      assertCanGrantAdded(origem.permissoes, contextoDeConcessao(this.catalog, empresa, ator));
      const novoNome = validarNome(nome ?? `${origem.nome} (cópia)`.slice(0, 60));
      const copia = await repos.roles.create(empresaId, { nome: novoNome, descricao: origem.descricao, permissoes: [...origem.permissoes] });
      await repos.auditoria.record({ empresaId, event: AUTH_AUDIT.ROLE_CLONED, actorUserId: ator.userId, details: { origemId: id, roleId: copia.id } });
      return roleDto(copia);
    });
  }
}
