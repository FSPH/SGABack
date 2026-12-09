import type { Ator } from "./ator.ts";
import type { UnitOfWork } from "./ports.ts";

export interface AutenticadoInput {
  readonly userId: number | null;
  readonly empresaId: number | null;
  readonly isSuperAdmin: boolean;
  readonly permissions: ReadonlySet<string>;
}

/** Monta o Ator (quem opera) a partir do contexto autenticado; `isEmpresaAdmin` vem do banco (não do token). */
export class AtorResolver {
  constructor(private readonly uow: UnitOfWork) {}

  async resolver(auth: AutenticadoInput): Promise<Ator> {
    const usuario = auth.userId === null ? null : await this.uow.repos.usuarios.findById(auth.empresaId, auth.userId);
    return {
      userId: auth.userId,
      isSuperAdmin: auth.isSuperAdmin,
      isEmpresaAdmin: !auth.isSuperAdmin && usuario?.isEmpresaAdmin === true,
      permissions: auth.permissions,
    };
  }
}
