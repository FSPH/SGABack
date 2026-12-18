/**
 * Notificações internas por WhatsApp (admin): configuração, destinatários (digitados e CSV), mensagem de teste, histórico e reenvio.
 * Só o administrador chega aqui (guard `sistema.notificacoes.gerir` na rota). Auditoria: só nomes de campos e contagens, NUNCA telefones/nomes.
 * Telefone completo nunca vai para log nem para o histórico (mascarado). As credenciais da Evolution ficam no env: nada delas passa por aqui.
 */
import type { z } from "zod";
import { db } from "../../../platform/db/prisma.ts";
import { safeErrorCode } from "../../../platform/http/logRedact.ts";
import { getWhatsAppTransport, isWhatsAppEnabled } from "../../../platform/whatsapp/whatsapp.ts";
import { normalizeNome } from "../domain/notificacaoInterna.ts";
import {
  AddWhatsappRecipientsSchema, ImportWhatsappCsvSchema, SendWhatsappTestSchema, WhatsappConfigInputSchema,
  changedWhatsappFields, normalizeWhatsappPhone, parseWhatsappCsv,
  type WhatsappConfig, type WhatsappConfigInput, type WhatsappCsvRejected, type WhatsappRecipientInput, type WhatsappSource,
} from "../domain/notificacaoWhatsapp.ts";
import { UpdateRecipientSchema } from "../domain/notificacaoInterna.ts";
import {
  CaptacaoNotificacaoWhatsappConfigModel as ConfigModel,
  CaptacaoNotificacaoWhatsappDestinatarioModel as DestinatarioModel,
} from "../infra/CaptacaoNotificacaoWhatsapp.ts";
import { CaptacaoNotificacaoWhatsappOutboxModel as OutboxModel } from "../infra/CaptacaoNotificacaoWhatsappOutbox.ts";
import type { OutboxStatus } from "../infra/CaptacaoNotificacaoInterna.ts";
import { renderWhatsapp } from "../infra/notificacaoWhatsappTemplate.ts";
import { sampleEvent } from "../infra/notificacaoInternaTemplate.ts";
import type { Actor } from "./captacaoAgendaAdmin.ts";
import { audit } from "./captacaoAudit.ts";
import { CaptacaoError, notFound, parseOrThrow, validationError } from "./captacaoErrors.ts";
import { HistoryQuerySchema, PageQuerySchema, pageOf } from "./captacaoNotificacaoAdmin.ts";
import { avisarCriticosWhatsappAoLigar } from "./notificacaoAoLigar.ts";

export type { Actor };

const disabledError = () => new CaptacaoError(503, "WHATSAPP_DISABLED", "Envio por WhatsApp não configurado (Evolution) no sistema");

/** A Evolution está válida no env? Nunca devolve URL, chave nem instância. */
export const getStatus = (): { configured: boolean } => ({ configured: isWhatsAppEnabled() });

// ─── Configuração ───────────────────────────────────────────────────────────

export const getConfig = (): Promise<WhatsappConfig> => ConfigModel.get();

export async function updateConfig(body: unknown, actor: Actor): Promise<WhatsappConfig> {
  const input = parseOrThrow(WhatsappConfigInputSchema, body) as WhatsappConfigInput;
  const stored = await ConfigModel.get(); // fora da transação (a 1ª leitura da empresa pode criar a linha)
  const { updatedAt: _ignored, ...current } = stored;
  const fields = changedWhatsappFields(current, input);
  if (fields.length > 0) {
    await db().$transaction(async (tx) => {
      await ConfigModel.save(input, actor.userId, actor.now, tx);
      await audit("UPDATE_WHATSAPP_NOTIFICATION_CONFIG", actor.userId, actor.now, [{ details: { fields } }], tx);
    });
  }
  // Desligado -> ligado: avisa já os tipos que estão críticos agora (o job só reavisaria na próxima piora/lembrete).
  if (!stored.enabled && input.enabled) await avisarCriticosWhatsappAoLigar(actor.now);
  return ConfigModel.get();
}

// ─── Destinatários ──────────────────────────────────────────────────────────

export type WhatsappRecipientDto = { id: number; telefone: string; nome: string | null; source: string; optOut: boolean; createdAt: string };

export async function listRecipients(query: unknown) {
  const q = parseOrThrow(PageQuerySchema, query) as Required<z.infer<typeof PageQuerySchema>>;
  const { total, items } = await DestinatarioModel.list(q.page, q.pageSize);
  const dto: WhatsappRecipientDto[] = items.map((r) => ({ id: r.id, telefone: r.telefone, nome: r.nome, source: r.source, optOut: r.optOut, createdAt: r.createdAt.toISOString() }));
  return { items: dto, ...pageOf(q, total) };
}

export type AddSummary = { accepted: number; duplicates: number; rejected: number };

async function addAndAudit(recipients: WhatsappRecipientInput[], source: WhatsappSource, rejected: number, actor: Actor): Promise<AddSummary> {
  const created = await db().$transaction(async (tx) => {
    const count = await DestinatarioModel.addMany(recipients, source, actor.userId, tx);
    if (count > 0) await audit("ADD_WHATSAPP_NOTIFICATION_RECIPIENTS", actor.userId, actor.now, [{ details: { source, count } }], tx);
    return count;
  });
  return { accepted: created, duplicates: recipients.length - created, rejected };
}

/** Telefones digitados (com nome opcional): inválidos são recusados e contados; repetidos (na lista ou já cadastrados) são ignorados. */
export async function addRecipients(body: unknown, actor: Actor): Promise<AddSummary> {
  const { telefones } = parseOrThrow(AddWhatsappRecipientsSchema, body);
  const valid = new Map<string, string | null>();
  let rejected = 0;
  for (const entry of telefones) {
    const telefone = normalizeWhatsappPhone(typeof entry === "string" ? entry : entry.telefone);
    if (!telefone) { rejected++; continue; }
    const nome = typeof entry === "string" ? null : normalizeNome(entry.nome);
    if (!valid.has(telefone) || (nome && !valid.get(telefone))) valid.set(telefone, nome);
  }
  if (valid.size === 0) throw validationError({ telefones: "Nenhum telefone válido" });
  const unique = [...valid].map(([telefone, nome]) => ({ telefone, nome }));
  const summary = await addAndAudit(unique, "MANUAL", rejected, actor);
  return { ...summary, duplicates: telefones.length - rejected - summary.accepted };
}

export type WhatsappCsvImportResult = {
  modo: "previa" | "confirmar";
  /** Novos telefones (válidos, únicos no arquivo e ainda não cadastrados). Na confirmação, quantos foram gravados. */
  accepted: number;
  /** Repetidos no arquivo (com número da linha) + já cadastrados na empresa. */
  duplicates: { lines: number[]; alreadyRegistered: number };
  rejected: WhatsappCsvRejected[];
  totalLines: number;
  gravado: boolean;
};

export async function importCsv(body: unknown, actor: Actor): Promise<WhatsappCsvImportResult> {
  const { csv, modo } = parseOrThrow(ImportWhatsappCsvSchema, body);
  const parsed = parseWhatsappCsv(csv);
  if (parsed.totalLines === 0) throw validationError({ csv: "O arquivo está vazio" });
  const registered = await DestinatarioModel.existing(parsed.accepted);
  const fresh = parsed.accepted.filter((t) => !registered.has(t));
  const novos: WhatsappRecipientInput[] = fresh.map((telefone) => ({ telefone, nome: parsed.nomes.get(telefone) ?? null }));
  const base = { modo, duplicates: { lines: parsed.duplicates, alreadyRegistered: registered.size }, rejected: parsed.rejected, totalLines: parsed.totalLines };
  if (modo === "previa") return { ...base, accepted: fresh.length, gravado: false };
  const summary = await addAndAudit(novos, "CSV", parsed.rejected.length, actor);
  return { ...base, accepted: summary.accepted, gravado: true };
}

export async function removeRecipient(id: number, actor: Actor): Promise<void> {
  if (!(await DestinatarioModel.remove(id))) throw notFound("Destinatário não encontrado");
  await audit("REMOVE_WHATSAPP_NOTIFICATION_RECIPIENT", actor.userId, actor.now, [{}]);
}

/** Altera opt-out e/ou nome (nome vazio ou null limpa). Não audita (nome é dado pessoal; mesmo critério do e-mail). */
export async function updateRecipient(id: number, body: unknown): Promise<{ id: number; optOut: boolean; nome: string | null }> {
  const { optOut, nome } = parseOrThrow(UpdateRecipientSchema, body);
  const data: { optOut?: boolean; nome?: string | null } = {};
  if (optOut !== undefined) data.optOut = optOut;
  if (nome !== undefined) data.nome = normalizeNome(nome);
  const updated = await DestinatarioModel.update(id, data);
  if (!updated) throw notFound("Destinatário não encontrado");
  return { id, ...updated };
}

// ─── Teste, histórico e reenvio ─────────────────────────────────────────────

/** Envia o modelo atual com dados fictícios (e o nome cadastrado do número, se houver) para UM telefone, na hora (fora da fila), marcado "[TESTE]". */
export async function sendTest(body: unknown, actor: Actor): Promise<{ sent: true }> {
  const { telefone: raw } = parseOrThrow(SendWhatsappTestSchema, body);
  const to = normalizeWhatsappPhone(raw);
  if (!to) throw validationError({ telefone: "Telefone inválido (informe um celular com DDD)" });
  const transport = getWhatsAppTransport();
  if (!transport) throw disabledError();
  const config = await ConfigModel.get();
  const text = renderWhatsapp(config, [sampleEvent(actor.now)], config.timezone, await DestinatarioModel.nomeDe(to));
  try {
    await transport.send({ to, text: `[TESTE] ${text}` });
  } catch (err) {
    console.warn(`[notificacaoWhatsapp] falha na mensagem de teste: ${safeErrorCode(err, "SEND_ERROR")}`);
    throw new CaptacaoError(502, "SEND_FAILED", "Não foi possível enviar a mensagem de teste", undefined, { details: { reason: safeErrorCode(err, "SEND_ERROR") } });
  }
  return { sent: true };
}

export type WhatsappHistoryItemDto = {
  id: number; kind: string; status: string; to: string; attempts: number; lastError: string | null;
  nextAttemptAt: string; sentAt: string | null; createdAt: string;
};

export async function history(query: unknown) {
  const q = parseOrThrow(HistoryQuerySchema, query) as Required<Pick<z.infer<typeof HistoryQuerySchema>, "page" | "pageSize">> & { status?: OutboxStatus };
  const { total, items } = await OutboxModel.history(q.page, q.pageSize, q.status);
  const dto: WhatsappHistoryItemDto[] = items.map((r) => ({
    id: r.id, kind: r.kind, status: r.status, to: r.toMasked, attempts: r.attempts, lastError: r.lastError,
    nextAttemptAt: r.nextAttemptAt.toISOString(), sentAt: r.sentAt?.toISOString() ?? null, createdAt: r.createdAt.toISOString(),
  }));
  return { items: dto, ...pageOf(q, total) };
}

/** FAILED -> PENDING (o worker envia respeitando delay/janela/teto). Sem Evolution no sistema: 503. */
export async function resend(id: number, actor: Actor): Promise<{ id: number; status: "PENDING" }> {
  if (!isWhatsAppEnabled()) throw disabledError();
  if (await OutboxModel.requeueFailed(id, actor.now)) {
    await audit("RESEND_WHATSAPP_NOTIFICATION", actor.userId, actor.now, [{}]);
    return { id, status: "PENDING" };
  }
  const row = await OutboxModel.findStatus(id);
  if (!row) throw notFound("Aviso não encontrado");
  if (row.status !== "FAILED") throw new CaptacaoError(409, "INVALID_TRANSITION", "Só avisos com falha podem ser reenviados");
  throw new CaptacaoError(409, "CONTENT_EXPIRED", "O conteúdo deste aviso já foi apagado e não pode ser reenviado");
}
