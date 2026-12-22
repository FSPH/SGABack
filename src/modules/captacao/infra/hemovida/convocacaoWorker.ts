/**
 * Worker do outbox de WhatsApp da convocação de doadores (mesma estrutura do emailWorker).
 *
 * - Varredura a cada 30 s (`setInterval(...).unref()`), uma rodada por empresa ativa (forEachEmpresa, superfície "jobs"):
 *   falha numa empresa não impede as demais. Rodadas não se sobrepõem.
 * - Claim atômico com `FOR UPDATE SKIP LOCKED` (repositório): várias instâncias nunca enviam a mesma mensagem.
 * - Backoff 1/5/15/60 min; na 5ª falha => FAILED. SENDING preso há mais de 5 min volta a ser reivindicado (ou vira FAILED se esgotou).
 * - Duas filas na mesma tabela (FilaEnvio), na ordem de cada rodada: 1º as respostas automáticas do webhook (o doador está esperando),
 *   2º a convocação. As duas dividem o lote da rodada (BATCH_SIZE); cada uma tem o seu circuit breaker por empresa, contado no banco:
 *   convocação <= HEMOVIDA_CONVOCACAO_MAX_PER_HOUR e respostas <= HEMOVIDA_RESPOSTA_MAX_PER_HOUR (anti-loop) enviados (+ em envio) por
 *   hora. Estourar um teto pausa só aquela fila.
 * - Pausa de HEMOVIDA_CONVOCACAO_INTERVALO_MS (~2 s) entre mensagens: sem rajada na instância Evolution (única para todas as empresas).
 * - Antes de enviar, recheca o bloqueio do contato (o doador pode ter pedido para parar depois do enfileiramento, ou o envio estava
 *   SENDING quando o webhook cancelou os pendentes): bloqueado => CANCELED (CONTATO_BLOQUEADO), sem chamar o transporte. Chaves: a
 *   gravada no envio + as de busca do telefone (rotação da chave HMAC e envios antigos sem chave). CONFIRMA_BLOQUEIO não é barrado.
 * - `lastError` guarda só um código (safeErrorCode), nunca a mensagem da API (pode ecoar o telefone). SENT/FAILED/CANCELED apagam
 *   telefone e texto.
 * - SENT de CONVOCACAO marca o doador como contatado (hemovida_contato), como o botão manual da tela, e o repositório abre a conversa;
 *   respostas automáticas não marcam contato.
 * - O transporte é injetado: sem Evolution configurada (null) o worker não agenda nada.
 */
import { safeErrorCode } from "../../../../platform/http/logRedact.ts";
import type { WhatsAppTransport } from "../../../../platform/whatsapp/whatsapp.ts";
import { currentEmpresaId, forEachEmpresa } from "../../../../platform/tenant/tenantContext.ts";
import { captacaoSetting } from "../../application/captacaoConfig.ts";
import type { ConsultaBloqueioContato, TelefoneChaveHasher } from "../../application/convocacaoConversaPorts.ts";
import type { ConvocacaoRepository, EnvioReivindicado } from "../../application/hemovidaConvocacaoPorts.ts";
import { FILAS_ENVIO, respeitaBloqueio, type FilaEnvio } from "../../domain/convocacaoConversa.ts";
import { hemovidaConvocacaoRepository } from "./HemovidaConvocacaoRepository.ts";
import { bloqueioContatoConsulta } from "./bloqueioContatoConsulta.ts";
import { upsertContato } from "./hemovidaAjustes.ts";
import { telefoneChaveHmac } from "./telefoneChaveHmac.ts";

export const MAX_ATTEMPTS = 5;
/** Espera após a 1ª, 2ª, 3ª e 4ª falha. */
export const BACKOFF_MINUTES = [1, 5, 15, 60] as const;
export const STALE_SENDING_MS = 5 * 60_000;
export const POLL_INTERVAL_MS = 30_000;
const BATCH_SIZE = 10;
const HOUR_MS = 60 * 60_000;

export type ProcessResult = { sent: number; retried: number; failed: number; canceled: number };

/** lastError do envio barrado pelo bloqueio do contato (mesmo código do cancelamento de pendentes no webhook). */
export const ERRO_CONTATO_BLOQUEADO = "CONTATO_BLOQUEADO";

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
  /** Marca o doador como contatado após o envio de CONVOCACAO (padrão: upsertContato). */
  registrarContato?: (registro: string, empresaId: number) => Promise<void>;
  /** Bloqueio global de contato (padrão: bloqueioContatoConsulta). */
  bloqueios?: ConsultaBloqueioContato;
  /** Chaves de busca do telefone (padrão: telefoneChaveHmac). */
  hasher?: TelefoneChaveHasher;
  clock?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Teto por hora da convocação (padrão: HEMOVIDA_CONVOCACAO_MAX_PER_HOUR; 0 = sem teto). */
  hourlyCap?: number;
  /** Teto por hora das respostas automáticas (padrão: HEMOVIDA_RESPOSTA_MAX_PER_HOUR; 0 = sem teto). */
  respostaHourlyCap?: number;
  /** Pausa entre mensagens (padrão: HEMOVIDA_CONVOCACAO_INTERVALO_MS). */
  intervaloMs?: number;
  limit?: number;
};

const breakerWarnedAt = new Map<string, number>();

const FILA_LABEL: Record<FilaEnvio, string> = { CONVOCACAO: "convocação", RESPOSTA: "respostas automáticas" };

async function hourlyBudget(repo: ConvocacaoRepository, empresaId: number, now: Date, cap: number, fila: FilaEnvio): Promise<number | null> {
  if (cap <= 0) return null;
  const used = (await repo.countSentOrSendingSince(empresaId, new Date(now.getTime() - HOUR_MS), fila)) ?? 0;
  const remaining = cap - used;
  const key = `${empresaId}:${fila}`;
  if (remaining <= 0 && now.getTime() - (breakerWarnedAt.get(key) ?? 0) >= HOUR_MS) {
    breakerWarnedAt.set(key, now.getTime());
    console.warn(
      `[convocacaoWorker] empresa ${empresaId}: teto de ${cap} mensagens/hora (${FILA_LABEL[fila]}) atingido: fila pausada até a janela liberar`,
    );
  }
  return Math.max(0, remaining);
}

type DeliverDeps = {
  empresaId: number;
  transport: WhatsAppTransport;
  repo: ConvocacaoRepository;
  registrarContato: NonNullable<ProcessOptions["registrarContato"]>;
  bloqueios: ConsultaBloqueioContato;
  hasher: TelefoneChaveHasher;
  clock: () => Date;
};

/** O contato do envio está bloqueado agora? (chave gravada + chaves de busca do telefone; sem chave nenhuma => não há como saber). */
async function contatoBloqueado(row: EnvioReivindicado & { telefone: string }, deps: DeliverDeps): Promise<boolean> {
  if (!respeitaBloqueio(row.tipo)) return false;
  const chaves = new Set<string>();
  if (row.telefoneChave) chaves.add(row.telefoneChave);
  if (deps.hasher.configurado()) for (const c of deps.hasher.chavesBusca(row.telefone)) chaves.add(c);
  if (chaves.size === 0) return false;
  return (await deps.bloqueios.bloqueadas([...chaves])).size > 0;
}

async function deliver(row: EnvioReivindicado, deps: DeliverDeps): Promise<keyof ProcessResult> {
  const { empresaId, transport, repo, registrarContato, clock } = deps;
  if (!row.telefone || !row.texto) {
    await repo.marcarFalha(row.id, "MISSING_CONTENT", clock());
    return "failed";
  }
  if (await contatoBloqueado({ ...row, telefone: row.telefone }, deps)) {
    await repo.marcarCancelado(row.id, ERRO_CONTATO_BLOQUEADO, clock());
    return "canceled";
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
  if (row.tipo !== "CONVOCACAO") return "sent";
  try {
    await registrarContato(row.registro, empresaId);
  } catch (err) {
    // A mensagem já saiu: falha ao marcar o contato não volta o envio (só log, sem dado pessoal).
    console.error(`[convocacaoWorker] falha ao registrar contato do envio id=${row.id}: ${safeErrorCode(err)}`);
  }
  return "sent";
}

/**
 * Uma rodada NA EMPRESA DO CONTEXTO: recupera SENDING presos e, fila por fila na ordem de FILAS_ENVIO (respostas automáticas ANTES da
 * convocação), reivindica dentro do teto por hora da fila e do que sobrou do lote da rodada, e envia com pausa entre mensagens.
 */
export async function processConvocacoes(opts: ProcessOptions): Promise<ProcessResult> {
  const result: ProcessResult = { sent: 0, retried: 0, failed: 0, canceled: 0 };
  const { transport } = opts;
  if (!transport) return result;
  const deps: DeliverDeps = {
    empresaId: currentEmpresaId(),
    transport,
    repo: opts.repo ?? hemovidaConvocacaoRepository,
    registrarContato: opts.registrarContato ?? upsertContato,
    bloqueios: opts.bloqueios ?? bloqueioContatoConsulta,
    hasher: opts.hasher ?? telefoneChaveHmac,
    clock: opts.clock ?? (() => new Date()),
  };
  const { empresaId, repo, clock } = deps;
  const sleep = opts.sleep ?? defaultSleep;
  const intervaloMs = opts.intervaloMs ?? captacaoSetting("convocacaoIntervaloMs");
  const caps: Record<FilaEnvio, number> = {
    RESPOSTA: opts.respostaHourlyCap ?? captacaoSetting("respostaMaxPerHour"),
    CONVOCACAO: opts.hourlyCap ?? captacaoSetting("convocacaoMaxPerHour"),
  };

  const now = clock();
  const staleBefore = new Date(now.getTime() - STALE_SENDING_MS);
  result.failed += await repo.failExhaustedStale(empresaId, staleBefore, MAX_ATTEMPTS, now);
  let restante = opts.limit ?? BATCH_SIZE;
  let enviados = 0;
  // Ordem (FILAS_ENVIO): 1º respostas (sem o teto da convocação, só o anti-loop), 2º convocação (teto/hora e o que sobrou do lote).
  for (const fila of FILAS_ENVIO) {
    if (restante <= 0) break;
    const budget = await hourlyBudget(repo, empresaId, now, caps[fila], fila);
    if (budget === 0) continue;
    const limit = Math.min(restante, budget ?? Infinity);
    const rows = await repo.claim(empresaId, { now, staleBefore, limit, maxAttempts: MAX_ATTEMPTS, fila });
    restante -= rows.length;
    for (const row of rows) {
      if (enviados++ > 0 && intervaloMs > 0) await sleep(intervaloMs);
      try {
        result[await deliver(row, deps)]++;
      } catch (err) {
        // Falha ao checar o bloqueio ou gravar o resultado: a linha fica SENDING e é recuperada como presa.
        console.error(`[convocacaoWorker] falha ao processar envio id=${row.id}: ${safeErrorCode(err)}`);
      }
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
