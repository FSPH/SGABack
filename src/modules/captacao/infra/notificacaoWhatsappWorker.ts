/**
 * Worker do outbox dos avisos internos por WhatsApp (captacao_notif_wa_outbox). Mesmo desenho do notificacaoInternaWorker.ts
 * (claim atômico FOR UPDATE SKIP LOCKED, backoff 1/5/15/60 min, FAILED na 5ª falha, `lastError` só com código, varredura por empresa a cada 30 s).
 * Regras por empresa (configuração no banco): só envia se habilitado e DENTRO da janela de horário; no máximo `batchSize` por rodada e
 * `maxPerHour` por hora (contado no banco); espera aleatória [delayMin, delayMax] entre mensagens, sempre SEM linha em SENDING.
 * Sem Evolution configurada (env) não agenda nada. Telefone e texto nunca vão para log.
 */
import { safeErrorCode } from "../../../platform/http/logRedact.ts";
import { forEachEmpresa } from "../../../platform/tenant/tenantContext.ts";
import { getWhatsAppTransport, type WhatsAppTransport } from "../../../platform/whatsapp/whatsapp.ts";
import { isWithinWindow, randomDelayMs, sendBudget } from "../domain/notificacaoInterna.ts";
import type { WhatsappConfig } from "../domain/notificacaoWhatsapp.ts";
import { CaptacaoNotificacaoWhatsappConfigModel } from "./CaptacaoNotificacaoWhatsapp.ts";
import { CaptacaoNotificacaoWhatsappOutboxModel as Outbox, type ClaimedWhatsapp } from "./CaptacaoNotificacaoWhatsappOutbox.ts";
import { MAX_ATTEMPTS, POLL_INTERVAL_MS, STALE_SENDING_MS, nextAttemptAfter } from "./emailWorker.ts";
import { abortableSleep, type NotificacaoResult, type SleepFn } from "./notificacaoInternaWorker.ts";

const HOUR_MS = 60 * 60_000;

export type ProcessWhatsappOptions = {
  transport?: WhatsAppTransport | null;
  clock?: () => Date;
  random?: () => number;
  sleep?: SleepFn;
  signal?: AbortSignal;
  /** Config já lida (testes); padrão: lê do banco. */
  config?: WhatsappConfig | null;
};

async function deliver(row: ClaimedWhatsapp, transport: WhatsAppTransport, clock: () => Date): Promise<keyof NotificacaoResult> {
  if (!row.toPhone || !row.textBody) {
    await Outbox.markFailed(row.id, "MISSING_CONTENT", clock());
    return "failed";
  }
  try {
    await transport.send({ to: row.toPhone, text: row.textBody });
  } catch (err) {
    const code = safeErrorCode(err, "SEND_ERROR");
    const now = clock();
    const next = nextAttemptAfter(row.attempts, now);
    console.warn(`[notificacaoWhatsapp] falha ao enviar outbox id=${row.id} tentativa=${row.attempts}: ${code}`);
    if (next) {
      await Outbox.markRetry(row.id, next, code, now);
      return "retried";
    }
    await Outbox.markFailed(row.id, code, now);
    return "failed";
  }
  await Outbox.markSent(row.id, clock());
  return "sent";
}

/** Uma rodada NA EMPRESA DO CONTEXTO. Sem Evolution, desabilitada ou fora da janela => não faz nada. */
export async function processWhatsappOutbox(opts: ProcessWhatsappOptions = {}): Promise<NotificacaoResult> {
  const result: NotificacaoResult = { sent: 0, retried: 0, failed: 0 };
  const transport = opts.transport === undefined ? getWhatsAppTransport() : opts.transport;
  if (!transport) return result;
  const config = opts.config === undefined ? await CaptacaoNotificacaoWhatsappConfigModel.find() : opts.config;
  if (!config?.enabled) return result;
  const clock = opts.clock ?? (() => new Date());
  const sleep = opts.sleep ?? abortableSleep;

  const start = clock();
  if (!isWithinWindow(start, config)) return result;
  const staleBefore = new Date(start.getTime() - STALE_SENDING_MS);
  result.failed += await Outbox.failExhaustedStale(staleBefore, MAX_ATTEMPTS, start);
  let remaining = sendBudget(config, await Outbox.countSentOrSendingSince(new Date(start.getTime() - HOUR_MS)));

  while (remaining > 0 && !opts.signal?.aborted) {
    const now = clock();
    // A janela pode fechar no meio de um lote longo.
    if (!isWithinWindow(now, config)) break;
    const [row] = await Outbox.claim({ now, staleBefore: new Date(now.getTime() - STALE_SENDING_MS), limit: 1, maxAttempts: MAX_ATTEMPTS });
    if (!row) break;
    remaining--;
    try {
      result[await deliver(row, transport, clock)]++;
    } catch (err) {
      // Falha ao gravar o resultado: a linha fica SENDING e é recuperada como presa.
      console.error(`[notificacaoWhatsapp] falha ao atualizar outbox id=${row.id}: ${safeErrorCode(err)}`);
    }
    // Espera ANTES de reivindicar o próximo (nunca com linha em SENDING) e só se ainda há o que enviar.
    if (remaining > 0 && (await Outbox.hasDue(clock()))) await sleep(randomDelayMs(config, opts.random), opts.signal);
  }
  return result;
}

export type WhatsappWorkerHandle = { stop(): Promise<void> };

/** Varredura periódica de TODAS as empresas ativas. Sem Evolution não agenda nada. Rodadas não se sobrepõem. */
export function startNotificacaoWhatsappWorker(intervalMs = POLL_INTERVAL_MS): WhatsappWorkerHandle {
  if (!getWhatsAppTransport()) return { stop: async () => {} };
  const abort = new AbortController();
  let running: Promise<void> | null = null;
  const tick = () => {
    if (running) return;
    running = forEachEmpresa(
      async () => {
        await processWhatsappOutbox({ signal: abort.signal });
      },
      (empresaId, err) => console.error(`[notificacaoWhatsapp] falha na varredura da empresa ${empresaId}: ${safeErrorCode(err)}`),
      { surface: "jobs" },
    )
      .catch((err) => console.error(`[notificacaoWhatsapp] falha na varredura: ${safeErrorCode(err)}`))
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
