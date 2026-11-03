import { db } from "../lib/prisma.ts";
import type { Client } from "./CaptacaoAgenda.ts";

export type AuditEntry = {
  userId: number | null;
  action: string;
  agendaId?: number | null;
  agendamentoId?: number | null;
  at: Date;
};

/** Trilha de auditoria da Captação: só ids e ação (nunca dado pessoal). */
export class CaptacaoAuditLogModel {
  static async record(entries: AuditEntry[], client: Client = db()) {
    if (entries.length === 0) return 0;
    const { count } = await client.captacaoAuditLog.createMany({
      data: entries.map((e) => ({
        userId: e.userId,
        action: e.action,
        agendaId: e.agendaId ?? null,
        agendamentoId: e.agendamentoId ?? null,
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
