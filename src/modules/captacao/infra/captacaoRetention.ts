/**
 * Retenção / LGPD da Captação. Job diário (timer `unref`) e anonimização manual pelo admin/titular.
 *
 * Passado o prazo (CAPTACAO_RETENTION_DAYS, padrão 90 dias após o horário agendado):
 * - agendamento anonimizado (nome "Anonimizado"; e-mail, telefone, CPF, nascimento e ipHash nulos;
 *   personKey e tokenHash sem vínculo; instantes reduzidos ao dia; anonymizedAt preenchido);
 * - respostas do questionário apagadas;
 * - respostas às metas/situações da campanha (captacao_agendamento_metas): de agendamento COMPARECEU, SOMADAS ao contador agregado da
 *   campanha (captacao_campanha_meta_contagem) e APAGADAS na mesma transação (nenhum vínculo agendamento <-> resposta sobra); dos demais
 *   (e em qualquer eliminação a pedido do titular, inclusive a anonimização pelo admin) apagadas SEM somar;
 * - outbox do agendamento sem destinatário nem corpo (o que não saiu vira FAILED/RETENTION);
 * - outbox criado antes do corte sem conteúdo; outbox SENT há mais de 30 dias apagado.
 * Prazos próprios, mais curtos/longos:
 * - respostas do questionário (dado de saúde): CAPTACAO_ANSWERS_RETENTION_DAYS (padrão 7) após o horário;
 * - confirmação (link com o token) perde o corpo assim que o horário passa ou o agendamento sai de AGENDADO;
 * - nome na senha do check-in (tickets.customer_name, só senhas ligadas a agendamento): zerado junto da
 *   anonimização e, em qualquer caso, CAPTACAO_TICKET_NAME_RETENTION_DAYS (padrão 1) após a criação da senha;
 *   o vínculo ticket_id é mantido.
 * - trilha de auditoria: CAPTACAO_AUDIT_RETENTION_DAYS (padrão 365).
 * - orçamento de e-mail (captacao_email_quota): EMAIL_QUOTA_RETENTION_HOURS (48 h). NÃO é apagado na
 *   anonimização do agendamento (não tem vínculo com ele): apagar os dados não zera o teto por destinatário.
 * - pendente de confirmação vencido (double opt-in): varredura a cada PENDING_SWEEP_INTERVAL_MS marca
 *   EXPIRADO (libera a vaga) e anonimiza na hora, apagando respostas e e-mails (o titular nunca confirmou
 *   o endereço; não há finalidade para guardar nada).
 * - códigos de recuperação do cadastro de doador (captacao_doador_codigos) vencidos são apagados na mesma varredura,
 *   e o e-mail DONOR_RECOVERY_CODE (corpo com o código) vencido perde o corpo. O CADASTRO de doador em si NÃO tem
 *   prazo (decisão do controlador): só sai a pedido do titular/admin (captacaoDonor).
 * - e-mail CAMPAIGN_INVITE (corpo com o token do convite) que não saiu em CAMPAIGN_INVITE_TTL_HOURS (48 h) perde destinatário, assunto e
 *   corpo (FAILED/EXPIRED), na mesma varredura; trocar o link/mudar o público já limpa antes (captacaoConvite/captacaoCampanhaAdmin).
 * Tudo idempotente: rodar de novo não muda nada nem conta de novo.
 * POR EMPRESA: runRetention/runPendingExpiry atuam na empresa do contexto de tenant (db() escopado); os jobs periódicos as executam
 * uma vez por empresa ativa (forEachEmpresa: a falha numa empresa não impede as demais). Prazos/políticas vêm do ambiente (iguais para todas).
 */
import { db } from "../../../platform/db/prisma.ts";
import type { Client } from "./CaptacaoAgenda.ts";
import { CaptacaoAgendamentoModel } from "./CaptacaoAgendamento.ts";
import { CaptacaoCampanhaMetaModel } from "./CaptacaoCampanhaMeta.ts";
import { CaptacaoDoadorModel } from "./CaptacaoDoador.ts";
import { chamada } from "../../chamada/public/index.ts";
import { CaptacaoAuditLogModel } from "./CaptacaoAuditLog.ts";
import { CaptacaoEmailOutboxModel } from "./CaptacaoEmailOutbox.ts";
import { CaptacaoEmailQuotaModel } from "./CaptacaoEmailQuota.ts";
import { safeErrorCode } from "../../../platform/http/logRedact.ts";
import { forEachEmpresa } from "../../../platform/tenant/tenantContext.ts";
import { invalidateAvailability } from "../application/captacaoAvailabilityCache.ts";
import { CAPTACAO_ENV, captacaoSetting, intFromEnv } from "../application/captacaoConfig.ts";
import { DONOR_CODE_TTL_MINUTES } from "../application/captacaoDonor.ts";

export const DEFAULT_RETENTION_DAYS = CAPTACAO_ENV.retentionDays.fallback;
export const SENT_OUTBOX_RETENTION_DAYS = 30;
/**
 * Orçamento de e-mail (captacao_email_quota, só HMACs): guardado 48 h, acima da maior janela que ele
 * conta (24 h, teto por destinatário). Limpo na varredura de pendentes, então nunca passa de ~48 h + 5 min.
 */
export const EMAIL_QUOTA_RETENTION_HOURS = 48;
/** Convite da campanha fechada no outbox: corpo (com o token) e destinatário não ficam além disto (janela 24-72 h). */
export const CAMPAIGN_INVITE_TTL_HOURS = 48;
export const RETENTION_INTERVAL_MS = 24 * 60 * 60_000;
/** Varredura dos pendentes vencidos: curta, para os dados de quem não confirmou não ficarem guardados. */
export const PENDING_SWEEP_INTERVAL_MS = 5 * 60_000;
/** Primeira execução logo após o boot (sem competir com a subida do servidor). */
const FIRST_RUN_DELAY_MS = 60_000;
const BATCH_SIZE = 200;
const MAX_BATCHES_PER_RUN = 50;
const DAY_MS = 24 * 60 * 60_000;

/** CAPTACAO_RETENTION_DAYS validado; ausente/inválido => padrão (aviso no log se inválido). */
export function retentionDaysFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  return intFromEnv(CAPTACAO_ENV.retentionDays, env);
}

/** Como tratar as respostas de meta/situação ao anonimizar (ver CaptacaoCampanhaMetaModel.discardAnswers). */
export type AnonymizeOptions = {
  /** true SÓ na retenção automática: respostas de COMPARECEU viram contador agregado antes de apagar. false = descarta sem somar. */
  keepAggregate: boolean;
};

/**
 * Anonimiza `ids` dentro de uma transação existente. Limpeza (respostas e outbox) para TODOS os ids
 * (idempotente): cobre linha já anonimizada com resto pendente. Devolve quantos foram anonimizados agora.
 * `keepAggregate` é obrigatório (decisão explícita de cada chamador): o caminho do titular e o do pendente EXPIRADO passam false.
 */
export async function anonymizeInTx(tx: Client, ids: number[], now: Date, opts: AnonymizeOptions) {
  const anonymized = await CaptacaoAgendamentoModel.anonymize(tx, ids, now);
  const respostas = await CaptacaoAgendamentoModel.deleteRespostas(tx, ids);
  await CaptacaoCampanhaMetaModel.discardAnswers(tx, ids, opts);
  const outbox = await CaptacaoEmailOutboxModel.clearForAppointments(tx, ids, now);
  // Nome do doador copiado para a senha do check-in: some junto (o vínculo ticket_id é mantido).
  await chamada.clearCustomerNames(await CaptacaoAgendamentoModel.ticketIdsOf(tx, ids), tx);
  return { anonymized: anonymized.length, respostas, outbox };
}

const anonymizeBatch = (ids: number[], now: Date, opts: AnonymizeOptions) => db().$transaction((tx) => anonymizeInTx(tx, ids, now, opts));

export type PendingExpiryResult = { expired: number; anonymized: number; quotaDeleted: number; donorCodesDeleted: number };

/**
 * PENDENTE_CONFIRMACAO vencido -> EXPIRADO; todo EXPIRADO ainda com dados é anonimizado (respostas e
 * e-mails apagados). EXPIRADO é terminal, então anonimizar depois do UPDATE não tem corrida. Também apaga
 * o orçamento de e-mail com mais de EMAIL_QUOTA_RETENTION_HOURS.
 */
export async function runPendingExpiry(now: Date = new Date()): Promise<PendingExpiryResult> {
  const result: PendingExpiryResult = { expired: await CaptacaoAgendamentoModel.expirePending(db(), now), anonymized: 0, quotaDeleted: 0, donorCodesDeleted: 0 };
  // Vagas liberadas: a disponibilidade em cache (por processo) cai.
  if (result.expired > 0) invalidateAvailability();
  for (let i = 0; i < MAX_BATCHES_PER_RUN; i++) {
    const ids = await CaptacaoAgendamentoModel.expiredNotAnonymized(BATCH_SIZE);
    if (ids.length === 0) break;
    // EXPIRADO: o titular nunca confirmou nem compareceu: nada a agregar.
    result.anonymized += (await anonymizeBatch(ids, now, { keepAggregate: false })).anonymized;
    if (ids.length < BATCH_SIZE) break;
  }
  result.quotaDeleted = await CaptacaoEmailQuotaModel.deleteBefore(new Date(now.getTime() - EMAIL_QUOTA_RETENTION_HOURS * 60 * 60_000));
  // Códigos de recuperação do cadastro de doador: vencidos saem (e o e-mail com o código perde o corpo).
  result.donorCodesDeleted = await CaptacaoDoadorModel.deleteCodesExpiredBefore(now);
  await CaptacaoEmailOutboxModel.clearStaleRecoveryCodes(new Date(now.getTime() - DONOR_CODE_TTL_MINUTES * 60_000), now);
  await CaptacaoEmailOutboxModel.clearStaleInvites(new Date(now.getTime() - CAMPAIGN_INVITE_TTL_HOURS * 60 * 60_000), now);
  return result;
}

export type RetentionResult = {
  ticketNamesCleared: number;
  anonymized: number;
  respostasDeleted: number;
  outboxCleared: number;
  outboxDeleted: number;
  auditDeleted: number;
};

export type RetentionPolicy = { days: number; answersDays: number; auditDays: number; ticketNameDays: number };

export function retentionPolicyFromEnv(env: NodeJS.ProcessEnv = process.env): RetentionPolicy {
  return {
    days: retentionDaysFromEnv(env),
    answersDays: captacaoSetting("answersRetentionDays", env),
    auditDays: captacaoSetting("auditRetentionDays", env),
    ticketNameDays: captacaoSetting("ticketNameRetentionDays", env),
  };
}

const daysBefore = (now: Date, days: number) => new Date(now.getTime() - days * DAY_MS);

/** `days` sobrescreve só o prazo de anonimização; `policy` sobrescreve qualquer prazo (testes). */
export async function runRetention(now: Date = new Date(), days?: number, policy: Partial<RetentionPolicy> = {}): Promise<RetentionResult> {
  const p = { ...retentionPolicyFromEnv(), ...(days !== undefined ? { days } : {}), ...policy };
  const cutoff = daysBefore(now, p.days);
  const result: RetentionResult = { ticketNamesCleared: 0, anonymized: 0, respostasDeleted: 0, outboxCleared: 0, outboxDeleted: 0, auditDeleted: 0 };

  for (let i = 0; i < MAX_BATCHES_PER_RUN; i++) {
    const ids = await CaptacaoAgendamentoModel.retentionCandidates(cutoff, BATCH_SIZE);
    if (ids.length === 0) break;
    const batch = await anonymizeBatch(ids, now, { keepAggregate: true });
    result.anonymized += batch.anonymized;
    result.respostasDeleted += batch.respostas;
    result.outboxCleared += batch.outbox;
    if (ids.length < BATCH_SIZE) break;
  }

  result.respostasDeleted += await CaptacaoAgendamentoModel.deleteRespostasForSlotsBefore(daysBefore(now, p.answersDays));
  result.outboxCleared += await CaptacaoEmailOutboxModel.clearStaleConfirmations(now);
  result.outboxCleared += await CaptacaoEmailOutboxModel.clearContentCreatedBefore(cutoff, now);
  result.outboxDeleted = await CaptacaoEmailOutboxModel.deleteSentBefore(daysBefore(now, SENT_OUTBOX_RETENTION_DAYS));
  result.auditDeleted = await CaptacaoAuditLogModel.deleteBefore(daysBefore(now, p.auditDays));
  result.ticketNamesCleared = await chamada.clearCustomerNamesCreatedBefore(
    daysBefore(now, p.ticketNameDays),
    await CaptacaoAgendamentoModel.linkedTicketIds(),
  );
  return result;
}

/**
 * Anonimização de um agendamento específico (admin, a pedido do titular). Mesma limpeza da retenção, mas as respostas de meta/situação
 * são DESCARTADAS sem agregar (o pedido do titular vale como eliminação, igual ao link /excluir).
 */
export async function anonymizeAppointmentNow(id: number, now: Date): Promise<{ anonymizedNow: boolean }> {
  const batch = await anonymizeBatch([id], now, { keepAggregate: false });
  return { anonymizedNow: batch.anonymized > 0 };
}

export type RetentionHandle = { stop(): Promise<void> };

/**
 * Agenda a retenção (1ª rodada ~1 min após o boot, depois a cada 24 h) e a varredura dos pendentes
 * vencidos (a cada `pendingIntervalMs`). Timers `unref`.
 */
export function startRetentionJob(
  intervalMs = RETENTION_INTERVAL_MS,
  firstDelayMs = FIRST_RUN_DELAY_MS,
  pendingIntervalMs = PENDING_SWEEP_INTERVAL_MS,
): RetentionHandle {
  let current: Promise<unknown> | null = null;
  let sweeping: Promise<unknown> | null = null;
  const sweep = () => {
    if (sweeping) return;
    sweeping = forEachEmpresa(
      async (empresaId) => {
        const r = await runPendingExpiry();
        if (r.expired || r.anonymized) console.info(`[captacaoRetention] empresa=${empresaId} pendentes expirados=${r.expired} anonimizados=${r.anonymized}`);
      },
      (empresaId, err) => console.error(`[captacaoRetention] falha na varredura de pendentes (empresa ${empresaId}): ${safeErrorCode(err)}`),
    )
      .catch((err) => console.error(`[captacaoRetention] falha na varredura de pendentes: ${safeErrorCode(err)}`))
      .finally(() => {
        sweeping = null;
      });
  };
  const run = () => {
    if (current) return;
    current = forEachEmpresa(
      async (empresaId) => {
        const r = await runRetention();
        if (r.anonymized || r.respostasDeleted || r.outboxCleared || r.outboxDeleted || r.auditDeleted || r.ticketNamesCleared) {
          console.info(
            `[captacaoRetention] empresa=${empresaId} nomesDeSenhaLimpos=${r.ticketNamesCleared} anonimizados=${r.anonymized} respostas=${r.respostasDeleted} outboxLimpos=${r.outboxCleared} outboxApagados=${r.outboxDeleted} auditoriaApagada=${r.auditDeleted}`,
          );
        }
      },
      (empresaId, err) => console.error(`[captacaoRetention] falha (empresa ${empresaId}): ${safeErrorCode(err)}`),
    )
      .catch((err) => console.error(`[captacaoRetention] falha: ${safeErrorCode(err)}`))
      .finally(() => {
        current = null;
      });
  };
  const first = setTimeout(run, firstDelayMs);
  first.unref();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  const pendingTimer = setInterval(sweep, pendingIntervalMs);
  pendingTimer.unref();
  return {
    async stop() {
      clearTimeout(first);
      clearInterval(timer);
      clearInterval(pendingTimer);
      await Promise.all([current, sweeping]);
    },
  };
}
