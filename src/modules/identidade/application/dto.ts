import type { Usuario } from "../domain/usuario.ts";
import type { AuditRecord, EmpresaRecord, RoleRecord } from "./ports.ts";

export interface UsuarioDto {
  id: number;
  empresaId: number | null;
  nome: string;
  email: string;
  isActive: boolean;
  isEmpresaAdmin: boolean;
  isSuperAdmin: boolean;
  mustChangePassword: boolean;
  bloqueado: boolean;
  bloqueadoAte: string | null;
  ultimoLoginEm: string | null;
  roleIds: number[];
  grants: string[];
  denies: string[];
}

/** Nunca expõe o hash da senha nem contadores internos. */
export function usuarioDto(u: Usuario, now: Date): UsuarioDto {
  return {
    id: u.id,
    empresaId: u.empresaId,
    nome: u.nome,
    email: u.email,
    isActive: u.isActive,
    isEmpresaAdmin: u.isEmpresaAdmin,
    isSuperAdmin: u.isSuperAdmin,
    mustChangePassword: u.mustChangePassword,
    bloqueado: u.isLocked(now),
    bloqueadoAte: u.isLocked(now) ? u.lockedUntil!.toISOString() : null,
    ultimoLoginEm: u.lastLoginAt?.toISOString() ?? null,
    roleIds: [...u.roleIds],
    grants: [...u.grants],
    denies: [...u.denies],
  };
}

/** Evento de auditoria para a API: nunca expõe o hash de IP. */
export const auditoriaDto = (r: AuditRecord) => ({
  id: r.id, at: r.at.toISOString(), empresaId: r.empresaId, event: r.event, actorUserId: r.actorUserId ?? null, targetUserId: r.targetUserId ?? null, details: r.details ?? null,
});

export interface RoleDto {
  id: number;
  nome: string;
  descricao: string | null;
  permissoes: string[];
  usuarios: number;
}

export const roleDto = (r: RoleRecord): RoleDto => ({
  id: r.id, nome: r.nome, descricao: r.descricao, permissoes: [...r.permissoes].sort(), usuarios: r.usuarios,
});

export interface EmpresaDto {
  id: number;
  nome: string;
  slug: string;
  cnpj: string | null;
  isActive: boolean;
  permissoesTeto: string[];
}

export const empresaDto = (e: EmpresaRecord): EmpresaDto => ({
  id: e.id, nome: e.nome, slug: e.slug, cnpj: e.cnpj, isActive: e.isActive, permissoesTeto: [...e.permissoesTeto].sort(),
});

export interface MeDto {
  usuario: { id: number; nome: string; email: string; isEmpresaAdmin: boolean; isSuperAdmin: boolean; mustChangePassword: boolean };
  empresa: { id: number; nome: string; slug: string } | null;
  permissoes: string[];
}
