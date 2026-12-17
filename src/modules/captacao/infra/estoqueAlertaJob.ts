/**
 * Job periódico do alerta de estoque sanguíneo crítico (timer `unref`, rodadas não se sobrepõem; stop() aguarda a
 * rodada em curso). Escopo global: uma verificação por rodada, sem iterar empresas. Sem webhook configurado fica desligado.
 */
import { safeErrorCode } from "../../../platform/http/logRedact.ts";
import type { VerificacaoResult } from "../application/estoqueAlerta.ts";

export type EstoqueAlertaJobDeps = {
  /** false => job no-op (ESTOQUE_ALERTA_WEBHOOK_URL ausente/inválida). */
  configurado: boolean;
  verificar: () => Promise<VerificacaoResult>;
};

export type EstoqueAlertaJobHandle = { stop(): Promise<void> };

export function startEstoqueAlertaJob(deps: EstoqueAlertaJobDeps, intervalMs: number): EstoqueAlertaJobHandle {
  if (!deps.configurado) {
    console.warn("[estoqueAlerta] ESTOQUE_ALERTA_WEBHOOK_URL não definida (ou inválida): alerta de estoque desligado");
    return { stop: async () => {} };
  }
  let current: Promise<void> | null = null;
  const tick = () => {
    if (current) return;
    current = deps
      .verificar()
      .then((r) => {
        if (r.notificados || r.resolvidos) console.info(`[estoqueAlerta] notificados=${r.notificados} resolvidos=${r.resolvidos}`);
      })
      .catch((err) => console.error(`[estoqueAlerta] falha na rodada: ${safeErrorCode(err)}`))
      .finally(() => {
        current = null;
      });
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return {
    async stop() {
      clearInterval(timer);
      await current;
    },
  };
}
