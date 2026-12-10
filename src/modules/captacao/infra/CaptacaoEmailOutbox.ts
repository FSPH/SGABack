import { Prisma } from "@prisma/client";
import { db } from "../../../platform/db/prisma.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";
import type { Client } from "./CaptacaoAgenda.ts";

/**
 * CONFIRMATION_REQUEST: só o link para confirmar (double opt-in); CONFIRMATION: confirmado, com instruções;
 * DUPLICATE_ATTEMPT: aviso ao titular de que alguém tentou agendar de novo com os dados dele (sem token).
 * DONOR_RECOVERY_CODE: código de 6 dígitos do cadastro de doador (sem agendamento: agendamento_id NULL).
 * CAMPAIGN_INVITE: link de convite da campanha fechada ao coordenador do parceiro (sem agendamento, com `campanha_id`; o corpo leva o
 * token e some no envio, como os demais). O que não saiu perde corpo/assunto/destinatário ao trocar o link ou mudar o público
 * (clearInvites) e, em qualquer caso, após CAMPAIGN_INVITE_TTL_HOURS (clearStaleInvites).
 */
export type CaptacaoEmailKind =
  | "CONFIRMATION_REQUEST"
  | "CONFIRMATION"
  | "CANCELLATION"
  | "DUPLICATE_ATTEMPT"
  | "DONOR_RECOVERY_CODE"
  | "CAMPAIGN_INVITE";
/** E-mails que carregam o link com o token em claro. */
const TOKEN_KINDS = ["CONFIRMATION_REQUEST", "CONFIRMATION"];
export type CaptacaoEmailStatus = "PENDING" | "SENDING" | "SENT" | "FAILED" | "SKIPPED";

/** Conteúdo já renderizado (services/emailTemplates.ts). */
export type OutboxContent = { subject: string; text: string; html: string };

/** Linha reivindicada pelo worker (status já SENDING, attempts já incrementado). */
export type ClaimedEmail = {
  id: number;
  toEmail: string | null;
  subject: string | null;
  textBody: string | null;
  htmlBody: string | null;
  attempts: number;
};

/** Campos do e-mail mostrados no detalhe do agendamento (sem destinatário nem corpo). */
export const emailStatusSelect = {
  id: true,
  kind: true,
  status: true,
  attempts: true,
  lastError: true,
  nextAttemptAt: true,
  sentAt: true,
  createdAt: true,
} satisfies Prisma.CaptacaoEmailOutboxSelect;

const CLEARED_CONTENT = { subject: null, textBody: null, htmlBody: null } as const;
const HAS_CONTENT = [
  { toEmail: { not: null } },
  { subject: { not: null } },
  { textBody: { not: null } },
  { htmlBody: { not: null } },
] satisfies Prisma.CaptacaoEmailOutboxWhereInput[];
/** Só o corpo (o destinatário fica até a retenção do agendamento). */
const HAS_BODY = HAS_CONTENT.slice(1);

/**
 * Outbox de e-mails da Captação.
 *
 * - A linha nasce na MESMA transação do agendamento/cancelamento (falha de SMTP nunca o desfaz).
 * - O corpo é montado na criação, porque o token de acesso só existe em claro nesse momento; ele fica
 *   em subject/textBody/htmlBody só até o envio (SENT limpa) ou até a retenção (captacaoRetention).
 * - Mailer desabilitado (sem SMTP_HOST) ou teto (destinatário/rede) => linha SKIPPED, sem destinatário nem
 *   corpo (minimização); a política fica em services/captacaoEmailQueue.ts e a contagem dos tetos em
 *   captacao_email_quota (CaptacaoEmailQuotaModel), que não depende do outbox.
 * - Confirmação (tem o link com o token) perde o corpo quando o agendamento é cancelado ou o horário passa.
 * - Ciclo: PENDING -> SENDING (claim) -> SENT | PENDING (retry com backoff) | FAILED (esgotou).
 */
export class CaptacaoEmailOutboxModel {
  static async enqueue(
    tx: Client,
    appointment: { id: number; donorEmail: string | null },
    kind: CaptacaoEmailKind,
    content: OutboxContent | null,
    skipReason?: string,
  ) {
    if (!appointment.donorEmail) return null;
    return this.insert(tx, appointment.id, appointment.donorEmail, kind, content, skipReason);
  }

  /** E-mail sem agendamento (código do cadastro de doador): mesma regra de SKIPPED/PENDING do `enqueue`. */
  static enqueueToRecipient(
    tx: Client,
    toEmail: string,
    kind: CaptacaoEmailKind,
    content: OutboxContent | null,
    skipReason?: string,
    campanhaId: number | null = null,
  ) {
    return this.insert(tx, null, toEmail, kind, content, skipReason, campanhaId);
  }

  private static insert(
    tx: Client,
    agendamentoId: number | null,
    toEmail: string,
    kind: CaptacaoEmailKind,
    content: OutboxContent | null,
    skipReason?: string,
    campanhaId: number | null = null,
  ) {
    const data = content
      ? {
          status: "PENDING",
          toEmail,
          subject: content.subject,
          textBody: content.text,
          htmlBody: content.html,
        }
      : { status: "SKIPPED", ...(skipReason ? { lastError: skipReason } : {}) };
    return tx.captacaoEmailOutbox.create({
      data: { empresaOperadoraId: currentEmpresaId(), agendamentoId, ...(campanhaId != null ? { campanhaId } : {}), kind, ...data },
      select: { id: true, status: true, lastError: true },
    });
  }

  /** Enviados desde `since` + em envio agora (circuit breaker global do worker). */
  static countSentOrSendingSince(since: Date) {
    return db().captacaoEmailOutbox.count({
      where: { OR: [{ status: "SENT", sentAt: { gte: since } }, { status: "SENDING" }] },
    });
  }

  /**
   * Reivindica até `limit` e-mails de forma atômica: PENDING vencidos e SENDING presos (worker morreu)
   * desde antes de `staleBefore`, ainda com tentativas. `FOR UPDATE SKIP LOCKED` + troca para SENDING
   * no mesmo comando => dois workers nunca pegam a mesma linha. `onlyId` restringe à tentativa imediata.
   * Ordem (importa quando o disjuntor global limita o lote): primeiro o que destrava um doador
   * (CONFIRMATION_REQUEST e CONFIRMATION), depois cancelamento, por último o aviso de duplicidade; dentro
   * de cada prioridade, por ordem de criação (quem entrou antes na fila sai antes).
   * POR EMPRESA: o claim roda no contexto de tenant (o job usa forEachEmpresa) e só reivindica linhas da empresa do contexto
   * (empresa_operadora_id no UPDATE e na subconsulta): um worker de A nunca marca SENDING nem envia e-mail de B.
   */
  static claim(opts: { now: Date; staleBefore: Date; limit: number; maxAttempts: number; onlyId?: number }) {
    const { now, staleBefore, limit, maxAttempts, onlyId } = opts;
    const byId = onlyId === undefined ? Prisma.empty : Prisma.sql`AND "id" = ${onlyId}`;
    const empresaId = currentEmpresaId();
    return db().$queryRaw<ClaimedEmail[]>`
      UPDATE "captacao_email_outbox" AS o
      SET "status" = 'SENDING', "attempts" = o."attempts" + 1, "updated_at" = ${now}
      WHERE o."empresa_operadora_id" = ${empresaId} AND o."id" IN (
        SELECT "id" FROM "captacao_email_outbox"
        WHERE "empresa_operadora_id" = ${empresaId}
          AND (("status" = 'PENDING' AND "next_attempt_at" <= ${now})
            OR ("status" = 'SENDING' AND "updated_at" < ${staleBefore} AND "attempts" < ${maxAttempts}))
          ${byId}
        ORDER BY CASE "kind" WHEN 'CONFIRMATION_REQUEST' THEN 0 WHEN 'CONFIRMATION' THEN 0 WHEN 'DONOR_RECOVERY_CODE' THEN 0
                             WHEN 'CANCELLATION' THEN 1 ELSE 2 END ASC,
                 "created_at" ASC, "id" ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING o."id", o."to_email" AS "toEmail", o."subject", o."text_body" AS "textBody",
                o."html_body" AS "htmlBody", o."attempts"`;
  }

  /** SENDING preso que já gastou todas as tentativas => FAILED (não reenvia sozinho). */
  static async failExhaustedStale(staleBefore: Date, maxAttempts: number, now: Date) {
    const { count } = await db().captacaoEmailOutbox.updateMany({
      where: { status: "SENDING", updatedAt: { lt: staleBefore }, attempts: { gte: maxAttempts } },
      data: { status: "FAILED", lastError: "STALE_SENDING", updatedAt: now },
    });
    return count;
  }

  /** SENDING -> SENT e apaga o corpo (que contém o token). Condicional: só quem reivindicou finaliza. */
  static markSent(id: number, now: Date) {
    return db().captacaoEmailOutbox.updateMany({
      where: { id, status: "SENDING" },
      data: { status: "SENT", sentAt: now, lastError: null, ...CLEARED_CONTENT, updatedAt: now },
    });
  }

  static markRetry(id: number, nextAttemptAt: Date, lastError: string, now: Date) {
    return db().captacaoEmailOutbox.updateMany({
      where: { id, status: "SENDING" },
      data: { status: "PENDING", nextAttemptAt, lastError, updatedAt: now },
    });
  }

  static markFailed(id: number, lastError: string, now: Date) {
    return db().captacaoEmailOutbox.updateMany({
      where: { id, status: "SENDING" },
      data: { status: "FAILED", lastError, updatedAt: now },
    });
  }

  /** Reenvio manual: FAILED com destinatário e corpo ainda presentes -> PENDING, tentativas zeradas. */
  static async requeueFailed(id: number, now: Date): Promise<boolean> {
    const { count } = await db().captacaoEmailOutbox.updateMany({
      where: { id, status: "FAILED", toEmail: { not: null }, htmlBody: { not: null } },
      data: { status: "PENDING", attempts: 0, nextAttemptAt: now, lastError: null, updatedAt: now },
    });
    return count > 0;
  }

  static findById(id: number) {
    return db().captacaoEmailOutbox.findUnique({
      where: { id },
      select: { id: true, status: true, agendamentoId: true, agendamento: { select: { donorEmail: true, anonymizedAt: true } } },
    });
  }

  /**
   * Agendamento cancelado (ou pedido de confirmação já usado): os e-mails com o link do token perdem o
   * corpo; o que ainda não saiu vira FAILED(`reason`) para não chegar depois. `kinds` restringe os tipos.
   */
  static async clearConfirmations(tx: Client, agendamentoIds: number[], now: Date, reason: string, kinds: string[] = TOKEN_KINDS) {
    if (agendamentoIds.length === 0) return 0;
    const where = { agendamentoId: { in: agendamentoIds }, kind: { in: kinds } };
    await tx.captacaoEmailOutbox.updateMany({
      where: { ...where, status: "PENDING" },
      data: { status: "FAILED", lastError: reason, updatedAt: now },
    });
    const { count } = await tx.captacaoEmailOutbox.updateMany({
      where: { ...where, OR: HAS_BODY },
      data: { ...CLEARED_CONTENT, updatedAt: now },
    });
    return count;
  }

  /**
   * Varredura: e-mail com o link do token perde o corpo (inclusive FAILED, que o admin poderia reenviar)
   * quando o horário já passou ou o link não serve mais: CONFIRMATION de agendamento que não está AGENDADO;
   * CONFIRMATION_REQUEST de agendamento que não está mais pendente ou cujo prazo venceu. PENDING vira
   * FAILED(EXPIRED). SENDING em curso fica para a próxima rodada.
   */
  static async clearStaleConfirmations(now: Date) {
    const stale = {
      OR: [
        { kind: "CONFIRMATION", agendamento: { OR: [{ slotStart: { lt: now } }, { status: { not: "AGENDADO" } }] } },
        {
          kind: "CONFIRMATION_REQUEST",
          agendamento: {
            OR: [{ slotStart: { lt: now } }, { status: { not: "PENDENTE_CONFIRMACAO" } }, { confirmExpiresAt: { lte: now } }],
          },
        },
      ],
    } satisfies Prisma.CaptacaoEmailOutboxWhereInput;
    await db().captacaoEmailOutbox.updateMany({
      where: { ...stale, status: "PENDING" },
      data: { status: "FAILED", lastError: "EXPIRED", updatedAt: now },
    });
    const { count } = await db().captacaoEmailOutbox.updateMany({
      where: { AND: [stale, { OR: HAS_BODY }], status: { not: "SENDING" } },
      data: { ...CLEARED_CONTENT, updatedAt: now },
    });
    return count;
  }

  // ─── Retenção ───────────────────────────────────────────────────────────

  /**
   * Agendamentos anonimizados: apaga destinatário e corpo; o que ainda não foi enviado vira FAILED
   * (RETENTION) para não ser reenviado. SENDING em curso só perde o conteúdo (o worker falha ao finalizar).
   */
  static async clearForAppointments(tx: Client, agendamentoIds: number[], now: Date) {
    if (agendamentoIds.length === 0) return 0;
    await tx.captacaoEmailOutbox.updateMany({
      where: { agendamentoId: { in: agendamentoIds }, status: "PENDING" },
      data: { status: "FAILED", lastError: "RETENTION", updatedAt: now },
    });
    const { count } = await tx.captacaoEmailOutbox.updateMany({
      where: { agendamentoId: { in: agendamentoIds }, OR: HAS_CONTENT },
      data: { toEmail: null, ...CLEARED_CONTENT, updatedAt: now },
    });
    return count;
  }

  /**
   * Códigos de recuperação vencidos (criados antes de `cutoff`): o que não saiu vira FAILED(EXPIRED) e o corpo
   * (que carrega o código) e o destinatário são apagados (sem vínculo com agendamento, ninguém mais os limparia). SENDING em curso fica para a próxima rodada.
   */
  static async clearStaleRecoveryCodes(cutoff: Date, now: Date) {
    const stale = { kind: "DONOR_RECOVERY_CODE", createdAt: { lt: cutoff } };
    await db().captacaoEmailOutbox.updateMany({
      where: { ...stale, status: "PENDING" },
      data: { status: "FAILED", lastError: "EXPIRED", updatedAt: now },
    });
    const { count } = await db().captacaoEmailOutbox.updateMany({
      where: { ...stale, status: { not: "SENDING" }, OR: HAS_CONTENT },
      data: { toEmail: null, ...CLEARED_CONTENT, updatedAt: now },
    });
    return count;
  }

  /**
   * Convite trocado ou público alterado: os e-mails CAMPAIGN_INVITE da campanha que ainda não saíram perdem destinatário, assunto e
   * corpo (o corpo carrega o token do link antigo); PENDING vira FAILED(`reason`) para não chegar depois. FAILED/SKIPPED só perdem o
   * conteúdo. SENT (corpo já limpo no envio) e SENDING (em curso, cai na varredura de TTL) não são tocados.
   */
  static async clearInvites(tx: Client, campanhaId: number, now: Date, reason: string) {
    const where = { campanhaId, kind: "CAMPAIGN_INVITE" };
    await tx.captacaoEmailOutbox.updateMany({
      where: { ...where, status: "PENDING" },
      data: { status: "FAILED", lastError: reason, updatedAt: now },
    });
    const { count } = await tx.captacaoEmailOutbox.updateMany({
      where: { ...where, status: { in: ["FAILED", "SKIPPED"] }, OR: HAS_CONTENT },
      data: { toEmail: null, ...CLEARED_CONTENT, updatedAt: now },
    });
    return count;
  }

  /**
   * Convites (CAMPAIGN_INVITE) criados antes de `cutoff`: o que não saiu vira FAILED(EXPIRED) e destinatário/assunto/corpo (o link
   * com o token) são apagados, de qualquer campanha. SENDING em curso fica para a próxima rodada.
   */
  static async clearStaleInvites(cutoff: Date, now: Date) {
    const stale = { kind: "CAMPAIGN_INVITE", createdAt: { lt: cutoff } };
    await db().captacaoEmailOutbox.updateMany({
      where: { ...stale, status: "PENDING" },
      data: { status: "FAILED", lastError: "EXPIRED", updatedAt: now },
    });
    const { count } = await db().captacaoEmailOutbox.updateMany({
      where: { ...stale, status: { not: "SENDING" }, OR: HAS_CONTENT },
      data: { toEmail: null, ...CLEARED_CONTENT, updatedAt: now },
    });
    return count;
  }

  /** Linhas criadas antes do corte não guardam destinatário nem corpo, qualquer que seja o vínculo. */
  static async clearContentCreatedBefore(cutoff: Date, now: Date) {
    const { count } = await db().captacaoEmailOutbox.updateMany({
      where: { createdAt: { lt: cutoff }, status: { not: "SENDING" }, OR: HAS_CONTENT },
      data: { toEmail: null, ...CLEARED_CONTENT, updatedAt: now },
    });
    return count;
  }

  static async deleteSentBefore(cutoff: Date) {
    const { count } = await db().captacaoEmailOutbox.deleteMany({ where: { status: "SENT", sentAt: { lt: cutoff } } });
    return count;
  }
}
