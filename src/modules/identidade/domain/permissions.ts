/**
 * Catálogo de permissões da própria identidade (convenção `modulo.recurso.acao`; gerir implica ler). Registrado em index.ts.
 * `plataforma.empresas.gerir` é só do super-admin (platformOnly): nunca atribuível a papel/usuário de empresa.
 */
import type { PermissionDef } from "../../../platform/auth/permissionRegistry.ts";

export const IDENTIDADE_PERMISSION = {
  USUARIOS_LER: "usuarios.ler",
  USUARIOS_GERIR: "usuarios.gerir",
  PAPEIS_LER: "papeis.ler",
  PAPEIS_GERIR: "papeis.gerir",
  AUDITORIA_LER: "auditoria.ler",
  PLATAFORMA_EMPRESAS_GERIR: "plataforma.empresas.gerir",
} as const;

export const IDENTIDADE_PERMISSION_DEFS: readonly PermissionDef[] = [
  { key: IDENTIDADE_PERMISSION.USUARIOS_LER, descricao: "Ver usuários da empresa" },
  { key: IDENTIDADE_PERMISSION.USUARIOS_GERIR, descricao: "Criar, editar, ativar/desativar e desbloquear usuários da empresa" },
  { key: IDENTIDADE_PERMISSION.PAPEIS_LER, descricao: "Ver papéis da empresa" },
  { key: IDENTIDADE_PERMISSION.PAPEIS_GERIR, descricao: "Criar, editar, clonar e excluir papéis da empresa" },
  { key: IDENTIDADE_PERMISSION.AUDITORIA_LER, descricao: "Ver a auditoria de acesso (login, permissões)" },
  { key: IDENTIDADE_PERMISSION.PLATAFORMA_EMPRESAS_GERIR, descricao: "Plataforma: gerir empresas operadoras (somente super-admin)", platformOnly: true },
];
