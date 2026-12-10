import { identidadeError } from "../domain/errors.ts";
import type { Usuario } from "../domain/usuario.ts";
import type { MeDto } from "./dto.ts";
import type { PermissaoEfetivaService } from "./PermissaoEfetivaService.ts";
import type { UnitOfWork } from "./ports.ts";

/** GET /api/auth/me: usuário, empresa e permissões efetivas (a tela decide o que mostrar; o servidor sempre re-autoriza). */
export class MeService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly permissoes: PermissaoEfetivaService,
  ) {}

  async montar(usuario: Usuario): Promise<MeDto> {
    const empresa = usuario.empresaId === null ? null : await this.uow.repos.empresas.findById(usuario.empresaId);
    const permissoes = [...(await this.permissoes.calcular(usuario))].sort();
    return {
      usuario: {
        id: usuario.id, nome: usuario.nome, email: usuario.email, isEmpresaAdmin: usuario.isEmpresaAdmin,
        isSuperAdmin: usuario.isSuperAdmin, mustChangePassword: usuario.mustChangePassword,
      },
      empresa: empresa ? { id: empresa.id, nome: empresa.nome, slug: empresa.slug } : null,
      permissoes,
    };
  }

  async obter(userId: number, empresaId: number | null): Promise<MeDto> {
    const usuario = await this.uow.repos.usuarios.findById(empresaId, userId);
    if (!usuario || !usuario.isActive) throw identidadeError.invalidSession();
    return this.montar(usuario);
  }
}
