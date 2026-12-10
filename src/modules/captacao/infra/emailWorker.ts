/**
 * Worker do outbox de e-mail da Captação.
 *
 * - Tentativa imediata pós-commit (`notifyEmailQueued`, fire-and-forget com catch) + varredura a cada
 *   30 s (`setInterval(...).unref()`), que cobre retries, quedas do processo e outras instâncias.
 * - Claim atômico com `FOR UPDATE SKIP LOCKED` (CaptacaoEmailOutboxModel.claim): várias instâncias
 *   podem rodar o worker sem enviar o mesmo e-mail duas vezes.
 * - Backoff 1/5/15/60 min; na 5ª falha => FAILED (reenvio manual pelo admin).
 * - SENDING preso há mais de 5 min (processo morreu no meio) volta a ser reivindicado; se já esgotou
 *   as tentativas, vira FAILED.
 * - `lastError` guarda só um código (ex.: "EAUTH 535"), nunca a mensagem do SMTP (pode ter o e-mail).
 * - Falha de e-mail NUNCA altera o agendamento: o worker só escreve no outbox.
 * - POR EMPRESA: o outbox, o claim e o teto são da empresa do contexto de tenant (a varredura roda uma vez por empresa ativa, em
 *   forEachEmpresa: falha numa empresa não impede as demais; a tentativa imediata herda o contexto da requisição).
 * - Circuit breaker (por empresa): no máximo CAPTACAO_EMAIL_MAX_PER_HOUR enviados (+ em envio) por hora, somando
 *   todas as instâncias (contado no banco). Estourou => a rodada não reivindica nada; os PENDING esperam.
 *   A janela é deslizante, então o envio volta assim que os envios de 1 h atrás saem da conta. Para que
 *   uma enxurrada não deixe doadores reais para trás: (1) a varredura reivindica primeiro
 *   CONFIRMATION_REQUEST/CONFIRMATION, por ordem de criação (CaptacaoEmailOutboxModel.claim); (2) perto do
 *   teto (sobra <= IMMEDIATE_HEADROOM) a tentativa imediata não envia: o que acabou de entrar não passa à
 *   frente de quem já estava na fila; (3) pedidos de confirmação vencidos saem da fila na varredura de
 *   pendentes (5 min) e não gastam cota; (4) o teto por rede (CAPTACAO_EMAIL_MAX_PER_IP_HOUR) limita
 *   quanto uma origem consegue pôr na fila.
 */
import { CaptacaoEmailOutboxModel, type ClaimedEmail } from "./CaptacaoEmailOutbox.ts";
import { safeErrorCode } from "../../../platform/http/logRedact.ts";
import { captacaoSetting } from "../application/captacaoConfig.ts";
import { getTransport, type MailTransport } from "../../../platform/mail/mailer.ts";
import { currentEmpresaId, forEachEmpresa } from "../../../platform/tenant/tenantContext.ts";

export const MAX_ATTEMPTS = 5;
/** Espera após a 1ª, 2ª, 3ª e 4ª falha. */
export const BACKOFF_MINUTES = [1, 5, 15, 60] as const;
export const STALE_SENDING_MS = 5 * 60_000;
export const POLL_INTERVAL_MS = 30_000;
const BATCH_SIZE = 20;
const HOUR_MS = 60 * 60_000;
/** Sobra do teto global abaixo da qual só a varredura (em ordem de prioridade/criação) envia. */
export const IMMEDIATE_HEADROOM = BATCH_SIZE;

export type ProcessResult = { sent: number; retried: number; failed: number };

const breakerWarnedAt = new Map<number, number>();

/**
 * Quantos e-mails ainda cabem na hora corrente (null = sem teto). Aviso no log no máximo 1x/hora.
 */
async function hourlyBudget(now: Date, cap: number): Promise<number | null> {
  if (cap <= 0) return null;
  const used = (await CaptacaoEmailOutboxModel.countSentOrSendingSince(new Date(now.getTime() - HOUR_MS))) ?? 0;
  const remaining = cap - used;
  const empresaId = currentEmpresaId();
  if (remaining <= 0 && now.getTime() - (breakerWarnedAt.get(empresaId) ?? 0) >= HOUR_MS) {
    breakerWarnedAt.set(empresaId, now.getTime());
    console.warn(`[emailWorker] empresa ${empresaId}: teto de ${cap} e-mails/hora atingido: envio pausado até a janela liberar`);
  }
  return Math.max(0, remaining);
}

/** Próxima tentativa após `attempts` falhas, ou null se esgotou. */
export function nextAttemptAfter(attempts: number, now: Date): Date | null {
  if (attempts >= MAX_ATTEMPTS) return null;
  const minutes = BACKOFF_MINUTES[Math.min(Math.max(attempts, 1), BACKOFF_MINUTES.length) - 1];
  return new Date(now.getTime() + minutes * 60_000);
}

async function deliver(row: ClaimedEmail, transport: MailTransport, clock: () => Date): Promise<keyof ProcessResult> {
  if (!row.toEmail || !row.subject || !row.textBody || !row.htmlBody) {
    // Conteúdo apagado (retenção) ou linha inconsistente: não há o que enviar.
    await CaptacaoEmailOutboxModel.markFailed(row.id, "MISSING_CONTENT", clock());
    return "failed";
  }
  try {
    await transport.send({ to: row.toEmail, subject: row.subject, text: row.textBody, html: row.htmlBody });
  } catch (err) {
    const code = safeErrorCode(err, "SEND_ERROR");
    const now = clock();
    const next = nextAttemptAfter(row.attempts, now);
    console.warn(`[emailWorker] falha ao enviar outbox id=${row.id} tentativa=${row.attempts}: ${code}`);
    if (next) {
      await CaptacaoEmailOutboxModel.markRetry(row.id, next, code, now);
      return "retried";
    }
    await CaptacaoEmailOutboxModel.markFailed(row.id, code, now);
    return "failed";
  }
  await CaptacaoEmailOutboxModel.markSent(row.id, clock());
  return "sent";
}

export type ProcessOptions = {
  onlyId?: number;
  limit?: number;
  transport?: MailTransport | null;
  clock?: () => Date;
  /** Teto global por hora (padrão: CAPTACAO_EMAIL_MAX_PER_HOUR; 0 = sem teto). */
  hourlyCap?: number;
};

/** Uma rodada NA EMPRESA DO CONTEXTO: recupera SENDING presos, reivindica e envia. Sem mailer => não faz nada. */
export async function processOutbox(opts: ProcessOptions = {}): Promise<ProcessResult> {
  const result: ProcessResult = { sent: 0, retried: 0, failed: 0 };
  const transport = opts.transport === undefined ? getTransport() : opts.transport;
  if (!transport) return result;
  const clock = opts.clock ?? (() => new Date());

  const now = clock();
  const staleBefore = new Date(now.getTime() - STALE_SENDING_MS);
  if (opts.onlyId === undefined) {
    result.failed += await CaptacaoEmailOutboxModel.failExhaustedStale(staleBefore, MAX_ATTEMPTS, now);
  }
  const budget = await hourlyBudget(now, opts.hourlyCap ?? captacaoSetting("emailMaxPerHour"));
  if (budget === 0) return result;
  // Tentativa imediata perto do teto: deixa a vaga para a fila, servida em ordem pela varredura.
  if (opts.onlyId !== undefined && budget !== null && budget <= IMMEDIATE_HEADROOM) return result;
  const limit = Math.min(opts.limit ?? BATCH_SIZE, budget ?? Infinity);
  const rows = await CaptacaoEmailOutboxModel.claim({
    now,
    staleBefore,
    limit,
    maxAttempts: MAX_ATTEMPTS,
    onlyId: opts.onlyId,
  });
  for (const row of rows) {
    try {
      result[await deliver(row, transport, clock)]++;
    } catch (err) {
      // Falha ao gravar o resultado: a linha fica SENDING e é recuperada como presa.
      console.error(`[emailWorker] falha ao atualizar outbox id=${row.id}: ${safeErrorCode(err)}`);
    }
  }
  return result;
}

// ─── Execução em background ─────────────────────────────────────────────────

const inFlight = new Set<Promise<unknown>>();

function track<T>(promise: Promise<T>): Promise<T> {
  inFlight.add(promise);
  void promise.finally(() => inFlight.delete(promise)).catch(() => {});
  return promise;
}

/** Aguarda as tentativas em andamento (shutdown limpo e testes). */
export async function idleEmailWorker(): Promise<void> {
  while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
}

/**
 * Tentativa imediata de um e-mail recém-enfileirado. Chamar DEPOIS do commit. Nunca lança: qualquer
 * erro fica no log e a varredura periódica tenta de novo.
 */
export function notifyEmailQueued(outboxId: number | null | undefined): void {
  if (!outboxId) return;
  void track(
    processOutbox({ onlyId: outboxId, limit: 1 }).catch((err) =>
      console.error(`[emailWorker] tentativa imediata falhou outbox id=${outboxId}: ${safeErrorCode(err)}`),
    ),
  );
}

export type EmailWorkerHandle = { stop(): Promise<void> };

/** Varredura periódica de TODAS as empresas ativas (uma rodada por empresa). Sem mailer configurado não agenda nada. Rodadas não se sobrepõem. */
export function startEmailWorker(intervalMs = POLL_INTERVAL_MS): EmailWorkerHandle {
  if (!getTransport()) return { stop: async () => {} };
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    void track(
      forEachEmpresa(
        async () => {
          await processOutbox();
        },
        (empresaId, err) => console.error(`[emailWorker] falha na varredura da empresa ${empresaId}: ${safeErrorCode(err)}`),
        { surface: "jobs" },
      )
        .catch((err) => console.error(`[emailWorker] falha na varredura: ${safeErrorCode(err)}`))
        .finally(() => {
          running = false;
        }),
    );
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  tick();
  return {
    async stop() {
      clearInterval(timer);
      await idleEmailWorker();
    },
  };
}
