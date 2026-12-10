import type { Prisma } from "@prisma/client";
import { db } from "../../../platform/db/prisma.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";
import type { Client } from "./CaptacaoAgenda.ts";

export type AuditEntry = {
  userId: number | null;
  action: string;
  agendaId?: number | null;
  agendamentoId?: number | null;
  /** Metadados da ação (JSON); nunca dado pessoal nem texto de consentimento. */
  details?: Record<string, unknown>;
  at: Date;
};

/** Trilha de auditoria da Captação: só ids e ação (nunca dado pessoal). */
export class CaptacaoAuditLogModel {
  static async record(entries: AuditEntry[], client: Client = db()) {
    if (entries.length === 0) return 0;
    const empresaOperadoraId = currentEmpresaId();
    const { count } = await client.captacaoAuditLog.createMany({
      data: entries.map((e) => ({
        empresaOperadoraId,
        userId: e.userId,
        action: e.action,
        agendaId: e.agendaId ?? null,
        agendamentoId: e.agendamentoId ?? null,
        ...(e.details ? { details: e.details as Prisma.InputJsonObject } : {}),
        at: e.at,
      })),
    });
    return count;
  }

  static async deleteBefore(cutoff: Date) {
    const { count } = await db().captacaoAuditLog.deleteMany({ where: { at: { lt: cutoff } } });
    return count;
  }
}
