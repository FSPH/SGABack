import type { Prisma } from "@prisma/client";
import type { AuditEntry, AuditRecord, AuditRepository } from "../application/ports.ts";
import type { AuthAuditEvent } from "../domain/auditEvents.ts";
import type { Db } from "./prismaDb.ts";

/** auth_audit_log: nunca grava senha, token nem IP em claro (só o HMAC). */
export class PrismaAuditRepository implements AuditRepository {
  constructor(private readonly db: Db) {}

  async record(entry: AuditEntry): Promise<void> {
    await this.db.authAuditLog.create({
      data: {
        empresaOperadoraId: entry.empresaId,
        event: entry.event,
        actorUserId: entry.actorUserId ?? null,
        targetUserId: entry.targetUserId ?? null,
        ipHash: entry.ipHash ?? null,
        details: (entry.details ?? undefined) as Prisma.InputJsonValue | undefined,
      },
    });
  }

  async list(empresaId: number | null, query: { page: number; pageSize: number; event?: string }): Promise<{ items: AuditRecord[]; total: number }> {
    const where: Prisma.AuthAuditLogWhereInput = { empresaOperadoraId: empresaId, ...(query.event ? { event: query.event } : {}) };
    const [rows, total] = await Promise.all([
      this.db.authAuditLog.findMany({ where, orderBy: { id: "desc" }, skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
      this.db.authAuditLog.count({ where }),
    ]);
    return {
      total,
      items: rows.map((r) => ({
        id: r.id.toString(), at: r.at, empresaId: r.empresaOperadoraId, event: r.event as AuthAuditEvent,
        actorUserId: r.actorUserId, targetUserId: r.targetUserId, ipHash: null, details: (r.details as Record<string, unknown> | null) ?? null,
      })),
    };
  }
}
