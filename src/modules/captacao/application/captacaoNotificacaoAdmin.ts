/**
 * Notificações internas por e-mail (admin): configuração, destinatários (usuários, digitados, CSV), e-mail de teste e histórico.
 * Só o administrador chega aqui (guard `sistema.notificacoes.gerir` na rota). Auditoria (só nomes de campos e contagens, NUNCA e-mails).
 * E-mails completos nunca vão para log nem para a resposta do histórico (destinatário mascarado).
 */
import { z } from "zod";
import { db } from "../../../platform/db/prisma.ts";
import { safeErrorCode } from "../../../platform/http/logRedact.ts";
import { getTransport } from "../../../platform/mail/mailer.ts";
import {
  AddRecipientsSchema, ImportCsvSchema, ImportUsersSchema, NotificacaoConfigInputSchema, SendTestSchema,
  changedConfigFields, normalizeEmail, parseRecipientsCsv,
  type CsvRejected, type NotificacaoConfig, type NotificacaoConfigInput, type RecipientSource,
} from "../domain/notificacaoInterna.ts";
import {
  CaptacaoNotificacaoConfigModel as ConfigModel,
  CaptacaoNotificacaoDestinatarioModel as DestinatarioModel,
  CaptacaoNotificacaoOutboxModel as OutboxModel,
  type OutboxStatus,
} from "../infra/CaptacaoNotificacaoInterna.ts";
import { renderNotificacao, sampleEvent, valuesOf } from "../infra/notificacaoInternaTemplate.ts";
import type { Actor } from "./captacaoAgendaAdmin.ts";

export type { Actor };
import { audit } from "./captacaoAudit.ts";
import { avisarCriticosAoLigar } from "./notificacaoAoLigar.ts";
import { CaptacaoError, notFound, parseOrThrow, validationError } from "./captacaoErrors.ts";

const PageQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
const HistoryQuerySchema = PageQuerySchema.extend({ status: z.enum(["PENDING", "SENDING", "SENT", "FAILED"]).optional() });
const OptOutSchema = z.object({ optOut: z.boolean() }).strict();

type Page = { page: number; pageSize: number; total: number };
const pageOf = (q: { page: number; pageSize: number }, total: number): Page => ({ page: q.page, pageSize: q.pageSize, total });

// ─── Configuração ───────────────────────────────────────────────────────────

export const getConfig = (): Promise<NotificacaoConfig> => ConfigModel.get();

export async function updateConfig(body: unknown, actor: Actor): Promise<NotificacaoConfig> {
  const input = parseOrThrow(NotificacaoConfigInputSchema, body) as NotificacaoConfigInput;
  const stored = await ConfigModel.get(); // fora da transação (a 1ª leitura da empresa pode criar a linha)
  const { updatedAt: _ignored, ...current } = stored;
  const fields = changedConfigFields(current, input);
  if (fields.length > 0) {
    await db().$transaction(async (tx) => {
      await ConfigModel.save(input, actor.userId, actor.now, tx);
      await audit("UPDATE_NOTIFICATION_CONFIG", actor.userId, actor.now, [{ details: { fields } }], tx);
    });
  }
  // Desligado -> ligado: avisa já os tipos que estão críticos agora (o job só reavisaria na próxima piora/lembrete).
  if (!stored.enabled && input.enabled) await avisarCriticosAoLigar(actor.now);
  return ConfigModel.get();
}

// ─── Destinatários ──────────────────────────────────────────────────────────

export type RecipientDto = { id: number; email: string; source: string; optOut: boolean; createdAt: string };

export async function listRecipients(query: unknown) {
  const q = parseOrThrow(PageQuerySchema, query) as Required<z.infer<typeof PageQuerySchema>>;
  const { total, items } = await DestinatarioModel.list(q.page, q.pageSize);
  const dto: RecipientDto[] = items.map((r) => ({ id: r.id, email: r.email, source: r.source, optOut: r.optOut, createdAt: r.createdAt.toISOString() }));
  return { items: dto, ...pageOf(q, total) };
}

export type AddSummary = { accepted: number; duplicates: number; rejected: number };

async function addAndAudit(emails: string[], source: RecipientSource, rejected: number, actor: Actor): Promise<AddSummary> {
  const created = await db().$transaction(async (tx) => {
    const count = await DestinatarioModel.addMany(emails, source, actor.userId, tx);
    if (count > 0) await audit("ADD_NOTIFICATION_RECIPIENTS", actor.userId, actor.now, [{ details: { source, count } }], tx);
    return count;
  });
  return { accepted: created, duplicates: emails.length - created, rejected };
}

/** E-mails digitados: inválidos são recusados e contados; repetidos (na lista ou já cadastrados) são ignorados. */
export async function addRecipients(body: unknown, actor: Actor): Promise<AddSummary> {
  const { emails } = parseOrThrow(AddRecipientsSchema, body);
  const valid = new Set<string>();
  let rejected = 0;
  for (const raw of emails) {
    const email = normalizeEmail(raw);
    if (email) valid.add(email);
    else rejected++;
  }
  if (valid.size === 0) throw validationError({ emails: "Nenhum e-mail válido" });
  const unique = [...valid];
  const summary = await addAndAudit(unique, "MANUAL", rejected, actor);
  return { ...summary, duplicates: emails.length - rejected - summary.accepted };
}

/** Usuários ATIVOS da empresa (campo e-mail), opcionalmente só os administradores da empresa. */
export async function importUsers(body: unknown, actor: Actor): Promise<AddSummary> {
  const { somenteAdmins } = parseOrThrow(ImportUsersSchema, body ?? {});
  const emails = [...new Set((await DestinatarioModel.companyUserEmails(somenteAdmins)).map(normalizeEmail).filter((e): e is string => e !== null))];
  return addAndAudit(emails, "USER", 0, actor);
}

export type CsvImportResult = {
  modo: "previa" | "confirmar";
  /** Novos e-mails (válidos, únicos no arquivo e ainda não cadastrados). Na confirmação, quantos foram gravados. */
  accepted: number;
  /** Repetidos no arquivo (com número da linha) + já cadastrados na empresa. */
  duplicates: { lines: number[]; alreadyRegistered: number };
  rejected: CsvRejected[];
  totalLines: number;
  gravado: boolean;
};

export async function importCsv(body: unknown, actor: Actor): Promise<CsvImportResult> {
  const { csv, modo } = parseOrThrow(ImportCsvSchema, body);
  const parsed = parseRecipientsCsv(csv);
  if (parsed.totalLines === 0) throw validationError({ csv: "O arquivo está vazio" });
  const registered = await DestinatarioModel.existing(parsed.accepted);
  const fresh = parsed.accepted.filter((e) => !registered.has(e));
  const base = { modo, duplicates: { lines: parsed.duplicates, alreadyRegistered: registered.size }, rejected: parsed.rejected, totalLines: parsed.totalLines };
  if (modo === "previa") return { ...base, accepted: fresh.length, gravado: false };
  const summary = await addAndAudit(fresh, "CSV", parsed.rejected.length, actor);
  return { ...base, accepted: summary.accepted, gravado: true };
}

export async function removeRecipient(id: number, actor: Actor): Promise<void> {
  if (!(await DestinatarioModel.remove(id))) throw notFound("Destinatário não encontrado");
  await audit("REMOVE_NOTIFICATION_RECIPIENT", actor.userId, actor.now, [{}]);
}

export async function setRecipientOptOut(id: number, body: unknown): Promise<{ id: number; optOut: boolean }> {
  const { optOut } = parseOrThrow(OptOutSchema, body);
  if (!(await DestinatarioModel.setOptOut(id, optOut))) throw notFound("Destinatário não encontrado");
  return { id, optOut };
}

// ─── Teste, histórico e reenvio ─────────────────────────────────────────────

/** Envia o template atual com dados fictícios para UM endereço, na hora (fora da fila). Sem SMTP no sistema: 503 claro. */
export async function sendTest(body: unknown, actor: Actor): Promise<{ sent: true }> {
  const { email: raw } = parseOrThrow(SendTestSchema, body);
  const to = normalizeEmail(raw);
  if (!to) throw validationError({ email: "E-mail inválido" });
  const transport = getTransport();
  if (!transport) throw new CaptacaoError(503, "MAILER_DISABLED", "Envio de e-mail não configurado (SMTP) no sistema");
  const config = await ConfigModel.get();
  const content = renderNotificacao(config, valuesOf(sampleEvent(actor.now), config.timezone));
  try {
    await transport.send({ to, subject: `[TESTE] ${content.subject}`, text: content.text, html: content.html });
  } catch (err) {
    console.warn(`[notificacaoInterna] falha no e-mail de teste: ${safeErrorCode(err, "SEND_ERROR")}`);
    throw new CaptacaoError(502, "SEND_FAILED", "Não foi possível enviar o e-mail de teste", undefined, { reason: safeErrorCode(err, "SEND_ERROR") });
  }
  return { sent: true };
}

export type HistoryItemDto = {
  id: number; kind: string; status: string; to: string; attempts: number; lastError: string | null;
  nextAttemptAt: string; sentAt: string | null; createdAt: string;
};

export async function history(query: unknown) {
  const q = parseOrThrow(HistoryQuerySchema, query) as Required<Pick<z.infer<typeof HistoryQuerySchema>, "page" | "pageSize">> & { status?: OutboxStatus };
  const { total, items } = await OutboxModel.history(q.page, q.pageSize, q.status);
  const dto: HistoryItemDto[] = items.map((r) => ({
    id: r.id, kind: r.kind, status: r.status, to: r.toMasked, attempts: r.attempts, lastError: r.lastError,
    nextAttemptAt: r.nextAttemptAt.toISOString(), sentAt: r.sentAt?.toISOString() ?? null, createdAt: r.createdAt.toISOString(),
  }));
  return { items: dto, ...pageOf(q, total) };
}

/** FAILED -> PENDING (o worker envia respeitando delay/janela/teto). Sem SMTP no sistema: 503. */
export async function resend(id: number, actor: Actor): Promise<{ id: number; status: "PENDING" }> {
  if (!getTransport()) throw new CaptacaoError(503, "MAILER_DISABLED", "Envio de e-mail não configurado (SMTP) no sistema");
  if (await OutboxModel.requeueFailed(id, actor.now)) {
    await audit("RESEND_NOTIFICATION", actor.userId, actor.now, [{}]);
    return { id, status: "PENDING" };
  }
  const row = await OutboxModel.findStatus(id);
  if (!row) throw notFound("Aviso não encontrado");
  if (row.status !== "FAILED") throw new CaptacaoError(409, "INVALID_TRANSITION", "Só avisos com falha podem ser reenviados");
  throw new CaptacaoError(409, "EMAIL_CONTENT_EXPIRED", "O conteúdo deste aviso já foi apagado e não pode ser reenviado");
}
