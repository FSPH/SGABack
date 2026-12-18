/**
 * Worker do outbox de WhatsApp da convocação de doadores (mesma estrutura do emailWorker).
 *
 * - Varredura a cada 30 s (`setInterval(...).unref()`), uma rodada por empresa ativa (forEachEmpresa, superfície "jobs"):
 *   falha numa empresa não impede as demais. Rodadas não se sobrepõem.
 * - Claim atômico com `FOR UPDATE SKIP LOCKED` (repositório): várias instâncias nunca enviam a mesma mensagem.
 * - Backoff 1/5/15/60 min; na 5ª falha => FAILED. SENDING preso há mais de 5 min volta a ser reivindicado (ou vira FAILED se esgotou).
 * - Circuit breaker por empresa: no máximo HEMOVIDA_CONVOCACAO_MAX_PER_HOUR enviados (+ em envio) por hora, contado no banco.
 * - Pausa de HEMOVIDA_CONVOCACAO_INTERVALO_MS (~2 s) entre mensagens: sem rajada na instância Evolution (única para todas as empresas).
 * - `lastError` guarda só um código (safeErrorCode), nunca a mensagem da API (pode ecoar o telefone). SENT/FAILED apagam telefone e texto.
 * - SENT marca o doador como contatado (hemovida_contato), como o botão manual da tela.
 * - O transporte é injetado: sem Evolution configurada (null) o worker não agenda nada.
 */
import { safeErrorCode } from "../../../../platform/http/logRedact.ts";
import type { WhatsAppTransport } from "../../../../platform/whatsapp/whatsapp.ts";
import { currentEmpresaId, forEachEmpresa } from "../../../../platform/tenant/tenantContext.ts";
import { captacaoSetting } from "../../application/captacaoConfig.ts";
import type { ConvocacaoRepository, EnvioReivindicado } from "../../application/hemovidaConvocacaoPorts.ts";
import { hemovidaConvocacaoRepository } from "./HemovidaConvocacaoRepository.ts";
import { upsertContato } from "./hemovidaAjustes.ts";

export const MAX_ATTEMPTS = 5;
/** Espera após a 1ª, 2ª, 3ª e 4ª falha. */
export const BACKOFF_MINUTES = [1, 5, 15, 60] as const;
export const STALE_SENDING_MS = 5 * 60_000;
export const POLL_INTERVAL_MS = 30_000;
const BATCH_SIZE = 10;
const HOUR_MS = 60 * 60_000;

export type ProcessResult = { sent: number; retried: number; failed: number };

/** Próxima tentativa após `attempts` falhas, ou null se esgotou. */
export function nextAttemptAfter(attempts: number, now: Date): Date | null {
  if (attempts >= MAX_ATTEMPTS) return null;
  const minutes = BACKOFF_MINUTES[Math.min(Math.max(attempts, 1), BACKOFF_MINUTES.length) - 1];
  return new Date(now.getTime() + minutes * 60_000);
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.());

export type ProcessOptions = {
  transport: WhatsAppTransport | null;
  repo?: ConvocacaoRepository;
  /** Marca o doador como contatado após o envio (padrão: upsertContato). */
  registrarContato?: (registro: string, empresaId: number) => Promise<void>;
  clock?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Teto por hora (padrão: HEMOVIDA_CONVOCACAO_MAX_PER_HOUR; 0 = sem teto). */
  hourlyCap?: number;
  /** Pausa entre mensagens (padrão: HEMOVIDA_CONVOCACAO_INTERVALO_MS). */
  intervaloMs?: number;
  limit?: number;
};

const breakerWarnedAt = new Map<number, number>();

async function hourlyBudget(repo: ConvocacaoRepository, empresaId: number, now: Date, cap: number): Promise<number | null> {
  if (cap <= 0) return null;
  const used = (await repo.countSentOrSendingSince(empresaId, new Date(now.getTime() - HOUR_MS))) ?? 0;
  const remaining = cap - used;
  if (remaining <= 0 && now.getTime() - (breakerWarnedAt.get(empresaId) ?? 0) >= HOUR_MS) {
    breakerWarnedAt.set(empresaId, now.getTime());
    console.warn(`[convocacaoWorker] empresa ${empresaId}: teto de ${cap} mensagens/hora atingido: envio pausado até a janela liberar`);
  }
  return Math.max(0, remaining);
}

async function deliver(
  row: EnvioReivindicado,
  empresaId: number,
  transport: WhatsAppTransport,
  repo: ConvocacaoRepository,
  registrarContato: NonNullable<ProcessOptions["registrarContato"]>,
  clock: () => Date,
): Promise<keyof ProcessResult> {
  if (!row.telefone || !row.texto) {
    await repo.marcarFalha(row.id, "MISSING_CONTENT", clock());
    return "failed";
  }
  try {
    await transport.send({ to: row.telefone, text: row.texto });
  } catch (err) {
    const code = safeErrorCode(err, "SEND_ERROR");
    const now = clock();
    const next = nextAttemptAfter(row.attempts, now);
    console.warn(`[convocacaoWorker] falha ao enviar envio id=${row.id} tentativa=${row.attempts}: ${code}`);
    if (next) {
      await repo.marcarRetry(row.id, next, code, now);
      return "retried";
    }
    await repo.marcarFalha(row.id, code, now);
    return "failed";
  }
  await repo.marcarEnviado(row.id, clock());
  try {
    await registrarContato(row.registro, empresaId);
  } catch (err) {
    // A mensagem já saiu: falha ao marcar o contato não volta o envio (só log, sem dado pessoal).
    console.error(`[convocacaoWorker] falha ao registrar contato do envio id=${row.id}: ${safeErrorCode(err)}`);
  }
  return "sent";
}

/** Uma rodada NA EMPRESA DO CONTEXTO: recupera SENDING presos, reivindica e envia com pausa entre mensagens. */
export async function processConvocacoes(opts: ProcessOptions): Promise<ProcessResult> {
  const result: ProcessResult = { sent: 0, retried: 0, failed: 0 };
  const { transport } = opts;
  if (!transport) return result;
  const repo = opts.repo ?? hemovidaConvocacaoRepository;
  const registrarContato = opts.registrarContato ?? upsertContato;
  const clock = opts.clock ?? (() => new Date());
  const sleep = opts.sleep ?? defaultSleep;
  const intervaloMs = opts.intervaloMs ?? captacaoSetting("convocacaoIntervaloMs");
  const empresaId = currentEmpresaId();

  const now = clock();
  const staleBefore = new Date(now.getTime() - STALE_SENDING_MS);
  result.failed += await repo.failExhaustedStale(empresaId, staleBefore, MAX_ATTEMPTS, now);
  const budget = await hourlyBudget(repo, empresaId, now, opts.hourlyCap ?? captacaoSetting("convocacaoMaxPerHour"));
  if (budget === 0) return result;
  const limit = Math.min(opts.limit ?? BATCH_SIZE, budget ?? Infinity);
  const rows = await repo.claim(empresaId, { now, staleBefore, limit, maxAttempts: MAX_ATTEMPTS });
  for (const [i, row] of rows.entries()) {
    if (i > 0 && intervaloMs > 0) await sleep(intervaloMs);
    try {
      result[await deliver(row, empresaId, transport, repo, registrarContato, clock)]++;
    } catch (err) {
      // Falha ao gravar o resultado: a linha fica SENDING e é recuperada como presa.
      console.error(`[convocacaoWorker] falha ao atualizar envio id=${row.id}: ${safeErrorCode(err)}`);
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

/** Aguarda as rodadas em andamento (shutdown limpo e testes). */
export async function idleConvocacaoWorker(): Promise<void> {
  while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
}

export type ConvocacaoWorkerHandle = { stop(): Promise<void> };

export type StartConvocacaoWorkerOptions = Omit<ProcessOptions, "clock" | "limit"> & { intervalMs?: number };

/** Varredura periódica de TODAS as empresas ativas. Sem transporte (Evolution não configurada) não agenda nada. */
export function startConvocacaoWorker(opts: StartConvocacaoWorkerOptions): ConvocacaoWorkerHandle {
  if (!opts.transport) return { stop: async () => {} };
  const { intervalMs = POLL_INTERVAL_MS, ...processOpts } = opts;
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    void track(
      forEachEmpresa(
        async () => {
          await processConvocacoes(processOpts);
        },
        (empresaId, err) => console.error(`[convocacaoWorker] falha na varredura da empresa ${empresaId}: ${safeErrorCode(err)}`),
        { surface: "jobs" },
      )
        .catch((err) => console.error(`[convocacaoWorker] falha na varredura: ${safeErrorCode(err)}`))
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
      await idleConvocacaoWorker();
    },
  };
}
