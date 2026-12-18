import { Prisma } from "@prisma/client";
import { db } from "../../../platform/db/prisma.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";
import type { Client } from "./CaptacaoAgenda.ts";
import type { NotificacaoKind, OutboxStatus } from "./CaptacaoNotificacaoInterna.ts";

/** Linha reivindicada pelo worker (status já SENDING, attempts já incrementado). */
export type ClaimedWhatsapp = { id: number; toPhone: string | null; textBody: string | null; attempts: number };

export type NewWhatsapp = { kind: NotificacaoKind; toPhone: string; toMasked: string; text: string };

/** SENT apaga o telefone completo e o texto; FAILED os mantém para o reenvio manual (o histórico só mostra o telefone mascarado). */
const CLEARED_CONTENT = { toPhone: null, textBody: null } as const;

/** Outbox dos avisos por WhatsApp (mesmo ciclo do outbox de e-mail interno), escopado pela empresa do contexto. */
export class CaptacaoNotificacaoWhatsappOutboxModel {
  static enqueueMany(items: NewWhatsapp[], client: Client = db()) {
    if (items.length === 0) return Promise.resolve({ count: 0 });
    const empresaOperadoraId = currentEmpresaId();
    return client.captacaoNotificacaoWhatsappOutbox.createMany({
      data: items.map((i) => ({ empresaOperadoraId, kind: i.kind, status: "PENDING", toPhone: i.toPhone, toMasked: i.toMasked, textBody: i.text })),
    });
  }

  /** Já existe aviso de estoque crítico (na fila, em envio ou enviado) criado desde `since`? Falhos não contam. */
  static async hasRecentEstoqueAviso(since: Date): Promise<boolean> {
    const row = await db().captacaoNotificacaoWhatsappOutbox.findFirst({
      where: { kind: "ESTOQUE_CRITICO", status: { in: ["PENDING", "SENDING", "SENT"] }, createdAt: { gte: since } },
      select: { id: true },
    });
    return row !== null;
  }

  /** Enviados desde `since` + em envio agora (teto/hora da empresa). */
  static countSentOrSendingSince(since: Date) {
    return db().captacaoNotificacaoWhatsappOutbox.count({ where: { OR: [{ status: "SENT", sentAt: { gte: since } }, { status: "SENDING" }] } });
  }

  /**
   * Reivindica até `limit` avisos da empresa do contexto (PENDING vencidos e SENDING presos), por ordem de criação, com
   * `FOR UPDATE SKIP LOCKED` + troca para SENDING no mesmo comando: duas instâncias nunca pegam a mesma linha.
   */
  static claim(opts: { now: Date; staleBefore: Date; limit: number; maxAttempts: number }) {
    const { now, staleBefore, limit, maxAttempts } = opts;
    const empresaId = currentEmpresaId();
    return db().$queryRaw<ClaimedWhatsapp[]>`
      UPDATE "captacao_notif_wa_outbox" AS o
      SET "status" = 'SENDING', "attempts" = o."attempts" + 1, "updated_at" = ${now}
      WHERE o."empresa_operadora_id" = ${empresaId} AND o."id" IN (
        SELECT "id" FROM "captacao_notif_wa_outbox"
        WHERE "empresa_operadora_id" = ${empresaId}
          AND (("status" = 'PENDING' AND "next_attempt_at" <= ${now})
            OR ("status" = 'SENDING' AND "updated_at" < ${staleBefore} AND "attempts" < ${maxAttempts}))
        ORDER BY "created_at" ASC, "id" ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING o."id", o."to_phone" AS "toPhone", o."text_body" AS "textBody", o."attempts"`;
  }

  /** Há aviso PENDING já vencido (evita esperar o delay sem nada para enviar). */
  static async hasDue(now: Date): Promise<boolean> {
    const row = await db().captacaoNotificacaoWhatsappOutbox.findFirst({ where: { status: "PENDING", nextAttemptAt: { lte: now } }, select: { id: true } });
    return row !== null;
  }

  /** SENDING preso que já gastou todas as tentativas => FAILED. */
  static async failExhaustedStale(staleBefore: Date, maxAttempts: number, now: Date) {
    const { count } = await db().captacaoNotificacaoWhatsappOutbox.updateMany({
      where: { status: "SENDING", updatedAt: { lt: staleBefore }, attempts: { gte: maxAttempts } },
      data: { status: "FAILED", lastError: "STALE_SENDING", updatedAt: now },
    });
    return count;
  }

  /** SENDING -> SENT e apaga telefone completo e texto. Condicional: só quem reivindicou finaliza. */
  static markSent(id: number, now: Date) {
    return db().captacaoNotificacaoWhatsappOutbox.updateMany({
      where: { id, status: "SENDING" },
      data: { status: "SENT", sentAt: now, lastError: null, ...CLEARED_CONTENT, updatedAt: now },
    });
  }

  static markRetry(id: number, nextAttemptAt: Date, lastError: string, now: Date) {
    return db().captacaoNotificacaoWhatsappOutbox.updateMany({
      where: { id, status: "SENDING" },
      data: { status: "PENDING", nextAttemptAt, lastError, updatedAt: now },
    });
  }

  /** SENDING -> FAILED (mantém telefone e texto para o reenvio). */
  static markFailed(id: number, lastError: string, now: Date) {
    return db().captacaoNotificacaoWhatsappOutbox.updateMany({
      where: { id, status: "SENDING" },
      data: { status: "FAILED", lastError, updatedAt: now },
    });
  }

  /** Reenvio manual: FAILED com telefone e texto ainda presentes -> PENDING, tentativas zeradas. */
  static async requeueFailed(id: number, now: Date): Promise<boolean> {
    const { count } = await db().captacaoNotificacaoWhatsappOutbox.updateMany({
      where: { id, status: "FAILED", toPhone: { not: null }, textBody: { not: null } },
      data: { status: "PENDING", attempts: 0, nextAttemptAt: now, lastError: null, updatedAt: now },
    });
    return count > 0;
  }

  static findStatus(id: number) {
    return db().captacaoNotificacaoWhatsappOutbox.findUnique({ where: { id }, select: { id: true, status: true } });
  }

  static async history(page: number, pageSize: number, status?: OutboxStatus) {
    const where: Prisma.CaptacaoNotificacaoWhatsappOutboxWhereInput = status ? { status } : {};
    const [total, items] = await Promise.all([
      db().captacaoNotificacaoWhatsappOutbox.count({ where }),
      db().captacaoNotificacaoWhatsappOutbox.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: { id: true, kind: true, status: true, toMasked: true, attempts: true, lastError: true, nextAttemptAt: true, sentAt: true, createdAt: true },
      }),
    ]);
    return { total, items };
  }
}
