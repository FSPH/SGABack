import type { Prisma } from "@prisma/client";
import type { AuditEntry, AuditRepository } from "../application/ports.ts";
import type { Db } from "./prismaDb.ts";

/** billing_audit_log: ator, ação, motivo e detalhes (nunca segredo do Stripe, e-mail ou dado pessoal). */
export class PrismaAuditRepository implements AuditRepository {
  constructor(private readonly db: Db) {}

  async record(entry: AuditEntry): Promise<void> {
    await this.db.billingAuditLog.create({
      data: {
        empresaId: entry.empresaId,
        actorUserId: entry.actorUserId,
        action: entry.action,
        motivo: entry.motivo,
        details: (entry.details ?? undefined) as Prisma.InputJsonValue | undefined,
      },
    });
  }
}
