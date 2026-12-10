import { db } from "../../../platform/db/prisma.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";
import type { Client } from "./CaptacaoAgenda.ts";

/**
 * Contagem do orçamento de e-mail da Captação (captacao_email_quota). Só HMACs, sem vínculo com o
 * agendamento: anonimizar/limpar agendamento e outbox não zera o teto por destinatário nem o por rede.
 * A política (quando contar, tetos) fica em services/captacaoEmailQueue.ts; a retenção apaga por idade.
 */
export class CaptacaoEmailQuotaModel {
  static record(tx: Client, entry: { recipientHash: string; ipHash: string | null }, now: Date) {
    return tx.captacaoEmailQuota.create({
      data: { empresaOperadoraId: currentEmpresaId(), recipientHash: entry.recipientHash, ipHash: entry.ipHash, createdAt: now },
      select: { id: true },
    });
  }

  static countForRecipientSince(tx: Client, recipientHash: string, since: Date) {
    return tx.captacaoEmailQuota.count({ where: { recipientHash, createdAt: { gte: since } } });
  }

  static countForIpSince(tx: Client, ipHash: string, since: Date) {
    return tx.captacaoEmailQuota.count({ where: { ipHash, createdAt: { gte: since } } });
  }

  static async deleteBefore(cutoff: Date) {
    const { count } = await db().captacaoEmailQuota.deleteMany({ where: { createdAt: { lt: cutoff } } });
    return count;
  }
}
