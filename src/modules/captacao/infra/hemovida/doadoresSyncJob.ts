/**
 * Job periódico do sync do espelho de doadores (formato do estoqueAlertaJob: timer `unref`, rodadas não se sobrepõem, stop() aguarda
 * a rodada em curso). Entre réplicas quem coordena é o lease no banco (a rodada de quem não pega o lease é no-op).
 * Primeira rodada ~30 s após o boot se o espelho nunca sincronizou ou já passou um intervalo desde o último sucesso.
 * Cada rodada também apaga o log de execuções antigo (retenção). Erros só como código.
 */
import { safeErrorCode } from "../../../../platform/http/logRedact.ts";
import type { ResultadoSync } from "../../application/hemovidaDoadoresSync.ts";

export type DoadoresSyncJobDeps = {
  /** false => job no-op (sem HEMOVIDA_DB_SERVER e fora do modo demo). */
  habilitado: boolean;
  sincronizar: () => Promise<ResultadoSync | null>;
  /** O espelho está vencido (nunca sincronizou ou o último sucesso é anterior a um intervalo)? */
  precisaSincronizar: () => Promise<boolean>;
  limparLog: () => Promise<number>;
};

export type DoadoresSyncJobOpts = { intervalMs: number; primeiraRodadaMs?: number };
export type DoadoresSyncJobHandle = { stop(): Promise<void> };

const LOG = "[hemovidaSync]";

export function startDoadoresSyncJob(deps: DoadoresSyncJobDeps, opts: DoadoresSyncJobOpts): DoadoresSyncJobHandle {
  if (!deps.habilitado) {
    console.warn(`${LOG} HEMOVIDA_DB_SERVER não definido (e HEMOVIDA_DEMO desligado): sync do espelho de doadores desligado`);
    return { stop: async () => {} };
  }
  let current: Promise<void> | null = null;

  const rodada = async () => {
    const r = await deps.sincronizar();
    if (r && r.status !== "SUCESSO") console.warn(`${LOG} rodada ${r.status}: ${r.erroCodigo ?? "-"}`);
    else if (r) console.info(`${LOG} ok: unicos=${r.contadores.unicos ?? 0} inseridos=${r.contadores.inseridos ?? 0} atualizados=${r.contadores.atualizados ?? 0} removidos=${r.contadores.removidos ?? 0}`);
    await deps.limparLog();
  };

  const tick = (filtro?: () => Promise<boolean>) => {
    if (current) return;
    current = (async () => {
      if (filtro && !(await filtro())) return;
      await rodada();
    })()
      .catch((err) => console.error(`${LOG} falha na rodada: ${safeErrorCode(err)}`))
      .finally(() => {
        current = null;
      });
  };

  const primeira = setTimeout(() => tick(deps.precisaSincronizar), opts.primeiraRodadaMs ?? 30_000);
  primeira.unref();
  const timer = setInterval(() => tick(), opts.intervalMs);
  timer.unref();
  return {
    async stop() {
      clearTimeout(primeira);
      clearInterval(timer);
      await current;
    },
  };
}
