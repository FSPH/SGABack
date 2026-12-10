/** Quem executa uma operação administrativa: já autenticado; as permissões são as EFETIVAS (resolvidas no servidor). */
export interface Ator {
  readonly userId: number | null;
  readonly isSuperAdmin: boolean;
  /** Administrador da própria empresa (nunca verdadeiro para o super-admin). */
  readonly isEmpresaAdmin: boolean;
  readonly permissions: ReadonlySet<string>;
}

/** Só administrador (da empresa) ou super-admin mexe em administradores. */
export const podeGerirAdmins = (ator: Ator): boolean => ator.isSuperAdmin || ator.isEmpresaAdmin;
