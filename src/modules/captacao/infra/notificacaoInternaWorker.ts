/**
 * Worker do outbox dos avisos internos por e-mail (captacao_notificacao_outbox). Mesmo desenho do emailWorker.ts (que fornece
 * as constantes de tentativas/backoff): claim atômico FOR UPDATE SKIP LOCKED, backoff 1/5/15/60 min, FAILED na 5ª falha,
 * `lastError` só com código, varredura por empresa (forEachEmpresa) a cada 30 s.
 * Regras próprias, por empresa (configuração no banco): só envia se habilitado e DENTRO da janela de horário; no máximo `batchSize`
 * por rodada e `maxPerHour` por hora (circuit breaker contado no banco); espera aleatória [delayMin, delayMax] entre e-mails.
 * Reivindica UMA linha por vez e espera ENTRE os envios (nunca com linha em SENDING): o delay longo não deixa linhas presas.
 * Config desabilitada/fora da janela: a fila só espera (nada é descartado).
 */
import { safeErrorCode } from "../../../platform/http/logRedact.ts";
import { getTransport, type MailTransport } from "../../../platform/mail/mailer.ts";
import { forEachEmpresa } from "../../../platform/tenant/tenantContext.ts";
import { isWithinWindow, randomDelayMs, sendBudget, type NotificacaoConfig } from "../domain/notificacaoInterna.ts";
import { CaptacaoNotificacaoConfigModel, CaptacaoNotificacaoOutboxModel, type ClaimedNotificacao } from "./CaptacaoNotificacaoInterna.ts";
import { anexosDoHtml } from "./estoqueEmailImagens.ts";
import { MAX_ATTEMPTS, POLL_INTERVAL_MS, STALE_SENDING_MS, nextAttemptAfter } from "./emailWorker.ts";

const HOUR_MS = 60 * 60_000;

export type NotificacaoResult = { sent: number; retried: number; failed: number };
export type SleepFn = (ms: number, signal?: AbortSignal) => Promise<void>;

/** Espera `ms`, encerrando antes se `signal` abortar (shutdown). */
export const abortableSleep: SleepFn = (ms, signal) =>
  new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });

export type ProcessNotificacaoOptions = {
  transport?: MailTransport | null;
  clock?: () => Date;
  random?: () => number;
  sleep?: SleepFn;
  signal?: AbortSignal;
  /** Config já lida (testes); padrão: lê do banco. */
  config?: NotificacaoConfig | null;
};

async function deliver(row: ClaimedNotificacao, transport: MailTransport, clock: () => Date): Promise<keyof NotificacaoResult> {
  if (!row.toEmail || !row.subject || !row.textBody || !row.htmlBody) {
    await CaptacaoNotificacaoOutboxModel.markFailed(row.id, "MISSING_CONTENT", clock());
    return "failed";
  }
  try {
    await transport.send({ to: row.toEmail, subject: row.subject, text: row.textBody, html: row.htmlBody, attachments: anexosDoHtml(row.htmlBody) });
  } catch (err) {
    const code = safeErrorCode(err, "SEND_ERROR");
    const now = clock();
    const next = nextAttemptAfter(row.attempts, now);
    console.warn(`[notificacaoInterna] falha ao enviar outbox id=${row.id} tentativa=${row.attempts}: ${code}`);
    if (next) {
      await CaptacaoNotificacaoOutboxModel.markRetry(row.id, next, code, now);
      return "retried";
    }
    await CaptacaoNotificacaoOutboxModel.markFailed(row.id, code, now);
    return "failed";
  }
  await CaptacaoNotificacaoOutboxModel.markSent(row.id, clock());
  return "sent";
}

/** Uma rodada NA EMPRESA DO CONTEXTO. Sem mailer, desabilitada ou fora da janela => não faz nada. */
export async function processNotificacaoOutbox(opts: ProcessNotificacaoOptions = {}): Promise<NotificacaoResult> {
  const result: NotificacaoResult = { sent: 0, retried: 0, failed: 0 };
  const transport = opts.transport === undefined ? getTransport() : opts.transport;
  if (!transport) return result;
  const config = opts.config === undefined ? await CaptacaoNotificacaoConfigModel.find() : opts.config;
  if (!config?.enabled) return result;
  const clock = opts.clock ?? (() => new Date());
  const sleep = opts.sleep ?? abortableSleep;

  const start = clock();
  if (!isWithinWindow(start, config)) return result;
  const staleBefore = new Date(start.getTime() - STALE_SENDING_MS);
  result.failed += await CaptacaoNotificacaoOutboxModel.failExhaustedStale(staleBefore, MAX_ATTEMPTS, start);
  const used = await CaptacaoNotificacaoOutboxModel.countSentOrSendingSince(new Date(start.getTime() - HOUR_MS));
  let remaining = sendBudget(config, used);

  while (remaining > 0 && !opts.signal?.aborted) {
    const now = clock();
    // A janela pode fechar no meio de um lote longo.
    if (!isWithinWindow(now, config)) break;
    const [row] = await CaptacaoNotificacaoOutboxModel.claim({ now, staleBefore: new Date(now.getTime() - STALE_SENDING_MS), limit: 1, maxAttempts: MAX_ATTEMPTS });
    if (!row) break;
    remaining--;
    try {
      result[await deliver(row, transport, clock)]++;
    } catch (err) {
      // Falha ao gravar o resultado: a linha fica SENDING e é recuperada como presa.
      console.error(`[notificacaoInterna] falha ao atualizar outbox id=${row.id}: ${safeErrorCode(err)}`);
    }
    // Espera ANTES de reivindicar o próximo (nunca com linha em SENDING) e só se ainda há o que enviar.
    if (remaining > 0 && (await CaptacaoNotificacaoOutboxModel.hasDue(clock()))) await sleep(randomDelayMs(config, opts.random), opts.signal);
  }
  return result;
}

export type NotificacaoWorkerHandle = { stop(): Promise<void> };

/** Varredura periódica de TODAS as empresas ativas. Sem mailer não agenda nada. Rodadas não se sobrepõem. */
export function startNotificacaoInternaWorker(intervalMs = POLL_INTERVAL_MS): NotificacaoWorkerHandle {
  if (!getTransport()) return { stop: async () => {} };
  const abort = new AbortController();
  let running: Promise<void> | null = null;
  const tick = () => {
    if (running) return;
    running = forEachEmpresa(
      async () => {
        await processNotificacaoOutbox({ signal: abort.signal });
      },
      (empresaId, err) => console.error(`[notificacaoInterna] falha na varredura da empresa ${empresaId}: ${safeErrorCode(err)}`),
      { surface: "jobs" },
    )
      .catch((err) => console.error(`[notificacaoInterna] falha na varredura: ${safeErrorCode(err)}`))
      .finally(() => {
        running = null;
      });
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  tick();
  return {
    async stop() {
      clearInterval(timer);
      abort.abort();
      await running;
    },
  };
}
