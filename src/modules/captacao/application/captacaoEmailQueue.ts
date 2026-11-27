/**
 * Política de enfileiramento de e-mail da Captação (os models só persistem):
 * - sem e-mail do doador => nada;
 * - mailer desabilitado => SKIPPED sem corpo;
 * - orçamento (captacao_email_quota, só HMACs; sobrevive à anonimização do agendamento):
 *   - teto por destinatário em 24 h (CAPTACAO_EMAIL_MAX_PER_RECIPIENT_DAY), contado pelo e-mail CANÔNICO
 *     (canonicalEmail: sem +tag, Gmail sem pontos), para "+1", "+2"... não furarem o teto;
 *   - teto por rede de origem por hora (CAPTACAO_EMAIL_MAX_PER_IP_HOUR, ipHash IPv4 /32 ou IPv6 /64), só
 *     para os e-mails que o POST público de agendamento dispara (pedido de confirmação e aviso de
 *     duplicidade): são os únicos que alguém sem o token consegue provocar contra um endereço de terceiro;
 *   - estourou => SKIPPED(RECIPIENT_CAP | IP_CAP) sem corpo.
 *   Sem CAPTACAO_PEPPER não há como calcular os HMACs e o orçamento não é contado (o POST público já
 *   responde 503 sem o pepper; só confirmações/cancelamentos seguem sem teto nesse ambiente mal configurado).
 * O corpo só é renderizado quando vai mesmo para o outbox.
 */
import type { Client } from "../infra/CaptacaoAgenda.ts";
import { CaptacaoEmailOutboxModel, type CaptacaoEmailKind, type OutboxContent } from "../infra/CaptacaoEmailOutbox.ts";
import { CaptacaoEmailQuotaModel } from "../infra/CaptacaoEmailQuota.ts";
import { captacaoSetting } from "./captacaoConfig.ts";
import { CaptacaoPepperError, captacaoHasherFromEnv, type CaptacaoHasher } from "../infra/captacaoToken.ts";
import { isMailerEnabled } from "../../../platform/mail/mailer.ts";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
export const RECIPIENT_CAP = "RECIPIENT_CAP";
export const IP_CAP = "IP_CAP";
export type BudgetExceeded = typeof RECIPIENT_CAP | typeof IP_CAP;

export type EmailBudget = {
  /** Rede (ipHash) que disparou o e-mail; null/ausente = admin, sistema ou portador do token. */
  ipHash?: string | null;
  /** Aplica o teto por rede (só os e-mails disparados pelo POST público de agendamento). */
  enforceIpBudget?: boolean;
  /**
   * "donorCode": código de recuperação do cadastro de doador. Balde próprio (HMACs de destinatário/rede em outro
   * espaço e teto próprio por destinatário/dia): não gasta o teto dos e-mails de agendamento do destinatário.
   */
  bucket?: "donorCode";
  /** Orçamento já reservado nesta transação (reserveEmailBudget): não confere nem conta de novo. */
  reserved?: boolean;
};

function quotaHasher(): CaptacaoHasher | null {
  try {
    return captacaoHasherFromEnv();
  } catch (err) {
    if (err instanceof CaptacaoPepperError) return null;
    throw err;
  }
}

/** Chaves do orçamento: baldes separados (agendamento x código de doador) com HMACs em espaços distintos. */
function quotaKeys(hasher: CaptacaoHasher, email: string, budget: EmailBudget) {
  return budget.bucket === "donorCode"
    ? hasher.donorQuotaHashes(email, budget.ipHash ?? null)
    : { recipientHash: hasher.recipientHash(email), ipHash: budget.ipHash ?? null };
}

/** Confere os tetos para `email` (sem gravar). Devolve o teto estourado ou null. */
export async function checkEmailBudget(tx: Client, email: string, budget: EmailBudget, now: Date): Promise<BudgetExceeded | null> {
  const hasher = quotaHasher();
  if (!hasher) return null;
  const keys = quotaKeys(hasher, email, budget);
  const perRecipient = captacaoSetting(budget.bucket === "donorCode" ? "donorCodeMaxPerRecipientDay" : "emailMaxPerRecipientDay");
  if (perRecipient > 0) {
    const used = await CaptacaoEmailQuotaModel.countForRecipientSince(tx, keys.recipientHash, new Date(now.getTime() - DAY_MS));
    if (used >= perRecipient) return RECIPIENT_CAP;
  }
  const perIp = captacaoSetting("emailMaxPerIpHour");
  if (budget.enforceIpBudget && keys.ipHash && perIp > 0) {
    const used = await CaptacaoEmailQuotaModel.countForIpSince(tx, keys.ipHash, new Date(now.getTime() - HOUR_MS));
    if (used >= perIp) return IP_CAP;
  }
  return null;
}

/**
 * Confere e, se couber, conta um uso para `email` (e para a rede `budget.ipHash`). Na mesma transação do
 * agendamento: rollback desfaz a contagem. Devolve o teto estourado (nada gravado) ou null.
 */
export async function reserveEmailBudget(tx: Client, email: string, budget: EmailBudget, now: Date): Promise<BudgetExceeded | null> {
  const exceeded = await checkEmailBudget(tx, email, budget, now);
  if (exceeded) return exceeded;
  const hasher = quotaHasher();
  if (hasher) await CaptacaoEmailQuotaModel.record(tx, quotaKeys(hasher, email, budget), now);
  return null;
}

export async function enqueueCaptacaoEmail(
  tx: Client,
  appointment: { id: number; donorEmail: string | null },
  kind: CaptacaoEmailKind,
  render: () => OutboxContent,
  now: Date,
  budget: EmailBudget = {},
) {
  if (!appointment.donorEmail) return null;
  if (!isMailerEnabled()) return CaptacaoEmailOutboxModel.enqueue(tx, appointment, kind, null);

  if (!budget.reserved) {
    const exceeded = await reserveEmailBudget(tx, appointment.donorEmail, budget, now);
    if (exceeded) {
      console.warn(`[captacao] teto de e-mails atingido (${exceeded}; agendamento id=${appointment.id}, ${kind})`);
      return CaptacaoEmailOutboxModel.enqueue(tx, appointment, kind, null, exceeded);
    }
  }
  return CaptacaoEmailOutboxModel.enqueue(tx, appointment, kind, render());
}
