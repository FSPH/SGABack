import { Prisma } from "@prisma/client";
import { db } from "../../../platform/db/prisma.ts";
import { prismaCode } from "../../../platform/db/prismaErrors.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";
import type { Client } from "./CaptacaoAgenda.ts";
import type { NotificacaoConfig, NotificacaoConfigInput, RecipientInput, RecipientSource } from "../domain/notificacaoInterna.ts";

export type OutboxStatus = "PENDING" | "SENDING" | "SENT" | "FAILED";
export type NotificacaoKind = "ESTOQUE_CRITICO";

/** Linha reivindicada pelo worker (status já SENDING, attempts já incrementado). */
export type ClaimedNotificacao = {
  id: number;
  toEmail: string | null;
  subject: string | null;
  textBody: string | null;
  htmlBody: string | null;
  attempts: number;
};

export type NewNotificacao = { kind: NotificacaoKind; toEmail: string; toMasked: string; subject: string; text: string; html: string };

const CLEARED_CONTENT = { toEmail: null, subject: null, textBody: null, htmlBody: null } as const;

/** Configuração (1 linha por empresa), destinatários e outbox dos avisos internos. Tudo escopado pela empresa do contexto. */
const toConfig = (row: Prisma.CaptacaoNotificacaoConfigGetPayload<object>): NotificacaoConfig => ({
  enabled: row.enabled, delayMinMs: row.delayMinMs, delayMaxMs: row.delayMaxMs, batchSize: row.batchSize, maxPerHour: row.maxPerHour,
  windowStart: row.windowStart, windowEnd: row.windowEnd, timezone: row.timezone, subject: row.subject, body: row.body,
  updatedAt: row.updatedAt.toISOString(),
});

export class CaptacaoNotificacaoConfigModel {
  /** Só leitura (não cria): null = a empresa nunca configurou (equivale a desabilitado). Usado pelo notifier e pelo worker. */
  static async find(): Promise<NotificacaoConfig | null> {
    const row = await db().captacaoNotificacaoConfig.findUnique({ where: { empresaOperadoraId: currentEmpresaId() } });
    return row ? toConfig(row) : null;
  }

  /** Lê a configuração da empresa (cria com os padrões do banco no 1º acesso). Chamar antes de abrir transação (P2002 aborta a tx). */
  static async get(client: Client = db()): Promise<NotificacaoConfig> {
    const empresaOperadoraId = currentEmpresaId();
    const upsert = () => client.captacaoNotificacaoConfig.upsert({ where: { empresaOperadoraId }, create: { empresaOperadoraId }, update: {} });
    const row = await upsert().catch((err) => {
      if (prismaCode(err) === "P2002") return upsert();
      throw err;
    });
    return toConfig(row);
  }

  static async save(input: NotificacaoConfigInput, userId: number | null, now: Date, client: Client = db()): Promise<void> {
    const empresaOperadoraId = currentEmpresaId();
    await client.captacaoNotificacaoConfig.upsert({
      where: { empresaOperadoraId },
      create: { empresaOperadoraId, ...input, updatedAt: now, updatedBy: userId },
      update: { ...input, updatedAt: now, updatedBy: userId },
    });
  }
}

export class CaptacaoNotificacaoDestinatarioModel {
  /** Insere os destinatários já normalizados (e-mail e nome); os e-mails que já existem na empresa são ignorados. Devolve quantos foram criados. */
  static async addMany(recipients: RecipientInput[], source: RecipientSource, userId: number | null, client: Client = db()): Promise<number> {
    if (recipients.length === 0) return 0;
    const empresaOperadoraId = currentEmpresaId();
    const { count } = await client.captacaoNotificacaoDestinatario.createMany({
      data: recipients.map(({ email, nome }) => ({ empresaOperadoraId, email, nome, source, createdBy: userId })),
      skipDuplicates: true,
    });
    return count;
  }

  /** Subconjunto de `emails` que já está cadastrado (prévia do CSV). */
  static async existing(emails: string[]): Promise<Set<string>> {
    if (emails.length === 0) return new Set();
    const rows = await db().captacaoNotificacaoDestinatario.findMany({ where: { email: { in: emails } }, select: { email: true } });
    return new Set(rows.map((r) => r.email));
  }

  static async list(page: number, pageSize: number) {
    const [total, items] = await Promise.all([
      db().captacaoNotificacaoDestinatario.count(),
      db().captacaoNotificacaoDestinatario.findMany({
        orderBy: [{ email: "asc" }, { id: "asc" }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: { id: true, email: true, nome: true, source: true, optOut: true, createdAt: true },
      }),
    ]);
    return { total, items };
  }

  static async remove(id: number): Promise<boolean> {
    const { count } = await db().captacaoNotificacaoDestinatario.deleteMany({ where: { id } });
    return count > 0;
  }

  /** Atualiza opt-out e/ou nome (campos ausentes não mudam). Devolve o estado final ou null se o destinatário não existe. */
  static async update(id: number, data: { optOut?: boolean; nome?: string | null }): Promise<{ optOut: boolean; nome: string | null } | null> {
    const { count } = await db().captacaoNotificacaoDestinatario.updateMany({ where: { id }, data });
    if (count === 0) return null;
    return db().captacaoNotificacaoDestinatario.findFirst({ where: { id }, select: { optOut: true, nome: true } });
  }

  /** Nome cadastrado para o e-mail (já normalizado), ou null. */
  static async nomeDe(email: string): Promise<string | null> {
    const row = await db().captacaoNotificacaoDestinatario.findFirst({ where: { email }, select: { nome: true } });
    return row?.nome ?? null;
  }

  /** Quem recebe o aviso (sem optOut), com o nome para a saudação. Teto de segurança: 5000. */
  static async activeRecipients(): Promise<RecipientInput[]> {
    const rows = await db().captacaoNotificacaoDestinatario.findMany({
      where: { optOut: false },
      orderBy: { id: "asc" },
      take: 5000,
      select: { email: true, nome: true },
    });
    return rows.map((r) => ({ email: r.email, nome: r.nome }));
  }

  /**
   * Usuários ATIVOS da empresa do contexto (e-mail em minúsculas). `User` não passa pelo filtro automático de tenant:
   * a empresa é explícita aqui. Só lê e-mail e nome.
   */
  static async companyUsers(onlyAdmins: boolean): Promise<Array<{ email: string; nome: string }>> {
    const rows = await db().user.findMany({
      where: { empresaOperadoraId: currentEmpresaId(), isActive: true, isSuperAdmin: false, ...(onlyAdmins ? { isEmpresaAdmin: true } : {}) },
      select: { email: true, nome: true },
      orderBy: { id: "asc" },
      take: 5000,
    });
    return rows.map((r) => ({ email: r.email.trim().toLowerCase(), nome: r.nome }));
  }
}

export class CaptacaoNotificacaoOutboxModel {
  static enqueueMany(items: NewNotificacao[], client: Client = db()) {
    if (items.length === 0) return Promise.resolve({ count: 0 });
    const empresaOperadoraId = currentEmpresaId();
    return client.captacaoNotificacaoOutbox.createMany({
      data: items.map((i) => ({
        empresaOperadoraId, kind: i.kind, status: "PENDING", toEmail: i.toEmail, toMasked: i.toMasked,
        subject: i.subject, textBody: i.text, htmlBody: i.html,
      })),
    });
  }

  /** Já existe aviso de estoque crítico (na fila, em envio ou enviado) criado desde `since`? Falhos não contam. */
  static async hasRecentEstoqueAviso(since: Date): Promise<boolean> {
    const row = await db().captacaoNotificacaoOutbox.findFirst({
      where: { kind: "ESTOQUE_CRITICO", status: { in: ["PENDING", "SENDING", "SENT"] }, createdAt: { gte: since } },
      select: { id: true },
    });
    return row !== null;
  }

  /** Enviados desde `since` + em envio agora (teto/hora da empresa). */
  static countSentOrSendingSince(since: Date) {
    return db().captacaoNotificacaoOutbox.count({ where: { OR: [{ status: "SENT", sentAt: { gte: since } }, { status: "SENDING" }] } });
  }

  /**
   * Reivindica até `limit` avisos da empresa do contexto (PENDING vencidos e SENDING presos), por ordem de criação, com
   * `FOR UPDATE SKIP LOCKED` + troca para SENDING no mesmo comando: duas instâncias nunca pegam a mesma linha.
   */
  static claim(opts: { now: Date; staleBefore: Date; limit: number; maxAttempts: number }) {
    const { now, staleBefore, limit, maxAttempts } = opts;
    const empresaId = currentEmpresaId();
    return db().$queryRaw<ClaimedNotificacao[]>`
      UPDATE "captacao_notificacao_outbox" AS o
      SET "status" = 'SENDING', "attempts" = o."attempts" + 1, "updated_at" = ${now}
      WHERE o."empresa_operadora_id" = ${empresaId} AND o."id" IN (
        SELECT "id" FROM "captacao_notificacao_outbox"
        WHERE "empresa_operadora_id" = ${empresaId}
          AND (("status" = 'PENDING' AND "next_attempt_at" <= ${now})
            OR ("status" = 'SENDING' AND "updated_at" < ${staleBefore} AND "attempts" < ${maxAttempts}))
        ORDER BY "created_at" ASC, "id" ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING o."id", o."to_email" AS "toEmail", o."subject", o."text_body" AS "textBody",
                o."html_body" AS "htmlBody", o."attempts"`;
  }

  /** Há aviso PENDING já vencido (evita esperar o delay sem nada para enviar). */
  static async hasDue(now: Date): Promise<boolean> {
    const row = await db().captacaoNotificacaoOutbox.findFirst({ where: { status: "PENDING", nextAttemptAt: { lte: now } }, select: { id: true } });
    return row !== null;
  }

  /** SENDING preso que já gastou todas as tentativas => FAILED. */
  static async failExhaustedStale(staleBefore: Date, maxAttempts: number, now: Date) {
    const { count } = await db().captacaoNotificacaoOutbox.updateMany({
      where: { status: "SENDING", updatedAt: { lt: staleBefore }, attempts: { gte: maxAttempts } },
      data: { status: "FAILED", lastError: "STALE_SENDING", updatedAt: now },
    });
    return count;
  }

  /** SENDING -> SENT e apaga destinatário completo e corpo. Condicional: só quem reivindicou finaliza. */
  static markSent(id: number, now: Date) {
    return db().captacaoNotificacaoOutbox.updateMany({
      where: { id, status: "SENDING" },
      data: { status: "SENT", sentAt: now, lastError: null, ...CLEARED_CONTENT, updatedAt: now },
    });
  }

  static markRetry(id: number, nextAttemptAt: Date, lastError: string, now: Date) {
    return db().captacaoNotificacaoOutbox.updateMany({
      where: { id, status: "SENDING" },
      data: { status: "PENDING", nextAttemptAt, lastError, updatedAt: now },
    });
  }

  static markFailed(id: number, lastError: string, now: Date) {
    return db().captacaoNotificacaoOutbox.updateMany({
      where: { id, status: "SENDING" },
      data: { status: "FAILED", lastError, updatedAt: now },
    });
  }

  /** Reenvio manual: FAILED com destinatário e corpo ainda presentes -> PENDING, tentativas zeradas. */
  static async requeueFailed(id: number, now: Date): Promise<boolean> {
    const { count } = await db().captacaoNotificacaoOutbox.updateMany({
      where: { id, status: "FAILED", toEmail: { not: null }, htmlBody: { not: null } },
      data: { status: "PENDING", attempts: 0, nextAttemptAt: now, lastError: null, updatedAt: now },
    });
    return count > 0;
  }

  static findStatus(id: number) {
    return db().captacaoNotificacaoOutbox.findUnique({ where: { id }, select: { id: true, status: true } });
  }

  static async history(page: number, pageSize: number, status?: OutboxStatus) {
    const where: Prisma.CaptacaoNotificacaoOutboxWhereInput = status ? { status } : {};
    const [total, items] = await Promise.all([
      db().captacaoNotificacaoOutbox.count({ where }),
      db().captacaoNotificacaoOutbox.findMany({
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
