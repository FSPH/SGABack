import type { AuditRecord, UnitOfWork } from "./ports.ts";

/** Consulta da trilha de auditoria de acesso (auth_audit_log): da empresa informada ou, com null, da plataforma (super-admin). */
export class AuditoriaService {
  constructor(private readonly uow: UnitOfWork) {}

  listar(empresaId: number | null, query: { page: number; pageSize: number; event?: string }): Promise<{ items: AuditRecord[]; total: number }> {
    return this.uow.repos.auditoria.list(empresaId, query);
  }
}
