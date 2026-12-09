import { impliedKeys } from "../domain/effectivePermissions.ts";
import type { PermissionCatalogPort, UnitOfWork } from "./ports.ts";

export interface PermissaoDto {
  key: string;
  descricao: string;
  platformOnly: boolean;
  /** Chaves que esta concede por implicação (escrever/gerir => ler; captacao.*.gerir => atendimento). */
  implica: string[];
  /** Presente quando o catálogo é listado por um ator de empresa: ele pode conceder esta chave? */
  concedivel?: boolean;
}

export interface ModuloPermissoesDto {
  modulo: string;
  permissoes: PermissaoDto[];
}

/** Catálogo de permissões: sincroniza a tabela `permissions` no boot e lista agrupado por módulo para a tela de papéis. */
export class PermissaoCatalogService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly catalog: PermissionCatalogPort,
  ) {}

  /** Upsert das chaves registradas (alvo das FKs de role_permissions). Idempotente. */
  async sincronizar(): Promise<number> {
    const items = this.catalog.list();
    await this.uow.repos.permissoes.sync(items);
    return items.length;
  }

  /**
   * `concedivel` (ator de empresa): chaves que o ator pode conceder; platformOnly só aparece para o super-admin.
   */
  listar(opts: { incluirPlatformOnly: boolean; concedivel?: ReadonlySet<string> }): ModuloPermissoesDto[] {
    const all = this.catalog.list();
    const keys = new Set(all.map((c) => c.key));
    const grupos = new Map<string, PermissaoDto[]>();
    for (const c of all) {
      if (c.platformOnly && !opts.incluirPlatformOnly) continue;
      const dto: PermissaoDto = {
        key: c.key, descricao: c.descricao, platformOnly: c.platformOnly === true, implica: impliedKeys(c.key, keys),
        ...(opts.concedivel ? { concedivel: !c.platformOnly && opts.concedivel.has(c.key) } : {}),
      };
      grupos.set(c.module, [...(grupos.get(c.module) ?? []), dto]);
    }
    return [...grupos.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([modulo, permissoes]) => ({ modulo, permissoes: permissoes.sort((a, b) => a.key.localeCompare(b.key)) }));
  }
}
