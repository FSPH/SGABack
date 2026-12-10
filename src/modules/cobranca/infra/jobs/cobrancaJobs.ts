/**
 * Jobs agendados da cobrança: avaliação diária, reconciliação periódica e limpeza de eventos LGPD.
 * Seguindo o contrato de JobHandle de captacao/index.ts. Só iniciados se COBRANCA_ENABLED=true.
 *
 * Advisory locks (pg_try_advisory_lock): seed fixo + empresaId como bigint, evita duplicidade entre réplicas.
 * Falha de uma empresa nunca derruba o job das outras.
 */
import { safeErrorCode } from "../../../../platform/http/logRedact.ts";
import { forEachEmpresa } from "../../../../platform/tenant/tenantContext.ts";
import { rootDb } from "../prismaDb.ts";
import type { AvaliacaoService } from "../../application/AvaliacaoService.ts";
import type { ReconciliacaoService } from "../../application/ReconciliacaoService.ts";

export type JobHandle = { stop(): Promise<void> };

/** Primeira rodada de avaliação: 60 s após o boot (catch-up). */
const AVALIACAO_FIRST_DELAY_MS = 60_000;
/** Intervalo diário (~03:00 BRT é derivado do offset; o job usa setInterval de 24 h, não cron). */
const AVALIACAO_INTERVAL_MS = 24 * 60 * 60_000;
/** Reconciliação a cada 6 horas. */
const RECONCILIACAO_INTERVAL_MS = 6 * 60 * 60_000;
/** Limpeza de eventos: diária, primeira rodada 90 s após o boot. */
const LIMPEZA_FIRST_DELAY_MS = 90_000;
const LIMPEZA_INTERVAL_MS = 24 * 60 * 60_000;
/** Eventos com mais de 90 dias têm payload substituído por '{}' e status=IGNORED. */
const LIMPEZA_RETENCAO_DIAS = 90;

/** Advisory lock seed para o job de avaliação. */
const LOCK_SEED_AVALIACAO = 7301;
/** Advisory lock seed para o job de reconciliação. */
const LOCK_SEED_RECONCILIACAO = 7302;

/** Tenta adquirir o advisory lock (session-level). Devolve true se adquirido. */
async function tryAdvisoryLock(seed: number, empresaId: number): Promise<boolean> {
  const result = await rootDb().$queryRaw<{ ok: boolean }[]>`
    SELECT pg_try_advisory_lock(${seed}::bigint, ${empresaId}::bigint) AS ok
  `;
  return result[0]?.ok === true;
}

/** Libera o advisory lock (session-level). Pooled connections: chamar sempre após o trabalho. */
async function releaseAdvisoryLock(seed: number, empresaId: number): Promise<void> {
  await rootDb().$queryRaw`
    SELECT pg_advisory_unlock(${seed}::bigint, ${empresaId}::bigint)
  `;
}

// ─── Job de avaliação diária ───────────────────────────────────────────────

function startAvaliacaoJob(avaliacao: AvaliacaoService): JobHandle {
  let current: Promise<unknown> | null = null;
  const run = () => {
    if (current) return;
    console.info("[cobrancaJobs] avaliação diária: iniciando");
    current = forEachEmpresa(
      async (empresaId) => {
        const locked = await tryAdvisoryLock(LOCK_SEED_AVALIACAO, empresaId);
        if (!locked) return; // outra réplica está processando
        try {
          const r = await avaliacao.reavaliar(empresaId, { source: "sistema", reason: "job_diario" });
          if (r.mudou) console.info(`[cobrancaJobs] avaliação empresa=${empresaId}: ${r.estadoAnterior} -> ${r.avaliacao.estado}`);
        } finally {
          await releaseAdvisoryLock(LOCK_SEED_AVALIACAO, empresaId).catch(() => {});
        }
      },
      (empresaId, err) => console.error(`[cobrancaJobs] avaliação empresa=${empresaId}: ${safeErrorCode(err)}`),
      { surface: "jobs" },
    )
      .catch((err) => console.error(`[cobrancaJobs] avaliação diária falhou: ${safeErrorCode(err)}`))
      .finally(() => {
        console.info("[cobrancaJobs] avaliação diária: concluída");
        current = null;
      });
  };
  const first = setTimeout(run, AVALIACAO_FIRST_DELAY_MS);
  first.unref();
  const timer = setInterval(run, AVALIACAO_INTERVAL_MS);
  timer.unref();
  return {
    async stop() {
      clearTimeout(first);
      clearInterval(timer);
      await current;
    },
  };
}

// ─── Job de reconciliação periódica ───────────────────────────────────────

function startReconciliacaoJob(reconciliacao: ReconciliacaoService): JobHandle {
  let current: Promise<unknown> | null = null;
  const run = () => {
    if (current) return;
    console.info("[cobrancaJobs] reconciliação periódica: iniciando");
    current = (async () => {
      // Busca contas com stripe_customer_id não nulo (integração disponível).
      const contas = await rootDb().billingConta.findMany({
        where: { stripeCustomerId: { not: null } },
        select: { empresaId: true },
        orderBy: { empresaId: "asc" },
      });
      for (const { empresaId } of contas) {
        // Verifica se a empresa ainda está ativa.
        const empresa = await rootDb().empresaOperadora.findUnique({ where: { id: empresaId }, select: { isActive: true } });
        if (!empresa?.isActive) continue;
        const locked = await tryAdvisoryLock(LOCK_SEED_RECONCILIACAO, empresaId);
        if (!locked) continue; // outra réplica processando
        try {
          const r = await reconciliacao.reconciliar(null, empresaId);
          if (r.semClienteStripe) continue; // sem cliente: não há o que reconciliar
          if (r.divergencias.length > 0) {
            console.warn(
              `[cobrancaJobs] reconciliação empresa=${empresaId}: ${r.divergencias.length} divergência(s): ${r.divergencias.map((d) => `${d.tipo}/${d.id}/${d.campo}`).join(", ")}`,
            );
          }
        } catch (err) {
          // integracaoDisponivel=false => GatewayError("unavailable"): pula silenciosamente.
          const code = safeErrorCode(err);
          if (code !== "STRIPE_UNAVAILABLE" && code !== "COBRANCA_UNAVAILABLE") {
            console.error(`[cobrancaJobs] reconciliação empresa=${empresaId}: ${code}`);
          }
        } finally {
          await releaseAdvisoryLock(LOCK_SEED_RECONCILIACAO, empresaId).catch(() => {});
        }
      }
    })()
      .catch((err) => console.error(`[cobrancaJobs] reconciliação periódica falhou: ${safeErrorCode(err)}`))
      .finally(() => {
        console.info("[cobrancaJobs] reconciliação periódica: concluída");
        current = null;
      });
  };
  const timer = setInterval(run, RECONCILIACAO_INTERVAL_MS);
  timer.unref();
  // Primeira rodada: 5 min após o boot (não bloqueia o início do servidor).
  const first = setTimeout(run, 5 * 60_000);
  first.unref();
  return {
    async stop() {
      clearTimeout(first);
      clearInterval(timer);
      await current;
    },
  };
}

// ─── Job de limpeza de eventos LGPD ───────────────────────────────────────

function startLimpezaEventosJob(): JobHandle {
  let current: Promise<unknown> | null = null;
  const run = () => {
    if (current) return;
    current = (async () => {
      const cutoff = new Date(Date.now() - LIMPEZA_RETENCAO_DIAS * 24 * 60 * 60_000);
      /* tenant-ok: billing_stripe_events é global (sem empresa_id na tabela); dbUnscoped permitido em modules/cobranca/infra */
      const result = await rootDb().$executeRaw`
        UPDATE billing_stripe_events
        SET payload = '{}'::jsonb,
            status  = 'IGNORED'
        WHERE received_at < ${cutoff}
          AND status IN ('PROCESSED', 'IGNORED')
          AND payload <> '{}'::jsonb
      `;
      if (result > 0) console.info(`[cobrancaJobs] limpeza de eventos LGPD: ${result} evento(s) com payload reduzido`);
    })()
      .catch((err) => console.error(`[cobrancaJobs] limpeza de eventos LGPD falhou: ${safeErrorCode(err)}`))
      .finally(() => {
        current = null;
      });
  };
  const first = setTimeout(run, LIMPEZA_FIRST_DELAY_MS);
  first.unref();
  const timer = setInterval(run, LIMPEZA_INTERVAL_MS);
  timer.unref();
  return {
    async stop() {
      clearTimeout(first);
      clearInterval(timer);
      await current;
    },
  };
}

// ─── Ponto de entrada ─────────────────────────────────────────────────────

export interface CobrancaJobDeps {
  readonly avaliacao: AvaliacaoService;
  readonly reconciliacao: ReconciliacaoService;
}

/** Inicia os três jobs da cobrança e devolve os handles para shutdown limpo. */
export function startJobs(deps: CobrancaJobDeps): JobHandle[] {
  return [
    startAvaliacaoJob(deps.avaliacao),
    startReconciliacaoJob(deps.reconciliacao),
    startLimpezaEventosJob(),
  ];
}
