import { applyEntitlements, getEntitlements } from "../../../platform/billing/entitlements.ts";
import { effectivePermissions } from "../domain/effectivePermissions.ts";
import type { Usuario } from "../domain/usuario.ts";
import type { PermissionCatalogPort, Repos, UnitOfWork } from "./ports.ts";

/**
 * Permissões efetivas do usuário: (papéis ∪ grants) − denies ∩ teto da empresa (domínio). Super-admin: só o escopo de plataforma
 * (nenhuma permissão de negócio): TODAS as chaves platformOnly do catálogo (qualquer módulo que registre uma, ex.: cobrança, vale sem a
 * identidade conhecê-lo). Empresa inativa ou inexistente => nada (fail-closed).
 */
export class PermissaoEfetivaService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly catalog: PermissionCatalogPort,
  ) {}

  /** `repos` permite calcular dentro da transação do chamador (leitura consistente com o que ele está alterando). */
  async calcular(usuario: Usuario, repos: Repos = this.uow.repos): Promise<Set<string>> {
    if (usuario.isSuperAdmin) return new Set(this.catalog.list().filter((p) => p.platformOnly).map((p) => p.key));
    if (usuario.empresaId === null) return new Set();
    const { empresas, roles } = repos;
    const empresa = await empresas.findById(usuario.empresaId);
    if (!empresa || !empresa.isActive) return new Set();
    const papeis = await roles.findByIds(usuario.empresaId, usuario.roleIds);
    const efetivas = effectivePermissions({
      catalog: this.catalog.list(),
      rolePermissions: papeis.flatMap((r) => r.permissoes),
      grants: usuario.grants,
      denies: usuario.denies,
      teto: empresa.permissoesTeto,
      isEmpresaAdmin: usuario.isEmpresaAdmin,
    });
    return new Set(applyEntitlements(efetivas, await getEntitlements(usuario.empresaId)));
  }
}
