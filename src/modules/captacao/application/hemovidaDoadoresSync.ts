/**
 * Caso de uso: sincronizar o espelho de doadores (full refresh) a partir do legado.
 *   lease (UPDATE condicional atômico, vale entre réplicas) -> lê a fonte -> deduplica/normaliza -> guarda contra origem vazia ou
 *   queda suspeita -> writer.substituirTudo (transação: upsert por hash + remove ausentes) -> registra SUCESSO/FALHA/ABORTADO.
 * Erros só viram código (safeErrorCode): a mensagem do driver do SQL Server nunca vai para log nem banco.
 */
import { safeErrorCode } from "../../../platform/http/logRedact.ts";
import type { HemovidaSyncStatus } from "../domain/hemovida.ts";
import { avaliarFrescor, avaliarNovaCarga, deduplicarPorRegistro, paraRegistroEspelho, type FrescorEspelho } from "../domain/hemovidaDoador.ts";
import {
  EspelhoOcupadoError,
  type Clock,
  type ContadoresSync,
  type DoadoresFonte,
  type EspelhoReader,
  type EspelhoWriter,
  type SyncEstadoRepository,
  type SyncOrigem,
  type SyncStatusFinal,
} from "./hemovidaDoadoresPorts.ts";

export type SincronizarDeps = {
  fonte: DoadoresFonte;
  writer: EspelhoWriter;
  reader: Pick<EspelhoReader, "contar">;
  estado: SyncEstadoRepository;
  clock: Clock;
  dddPadrao: () => string;
  /** Validade do lease (maior que a rodada mais lenta esperada; vencido, outra réplica assume). */
  leaseMs: number;
  /** Cooldown entre syncs MANUAIS (0 = sem cooldown). */
  manualCooldownMs: () => number;
};

export type PedidoSync = { origem: SyncOrigem; userId?: number | null; empresaId?: number | null };

export type ResultadoSync = {
  execucaoId: bigint;
  status: SyncStatusFinal;
  contadores: Partial<ContadoresSync>;
  erroCodigo: string | null;
};

export type InicioSync =
  | { iniciado: true; execucaoId: bigint; executar: () => Promise<ResultadoSync> }
  | { iniciado: false; motivo: "EM_ANDAMENTO" }
  | { iniciado: false; motivo: "COOLDOWN"; disponivelEm: Date };

const LOG = "[hemovidaSync]";

export function createSincronizarDoadores(deps: SincronizarDeps) {
  async function rodar(execucaoId: bigint, inicio: Date): Promise<ResultadoSync> {
    const contadores: Partial<ContadoresSync> = {};
    const fim = async (status: SyncStatusFinal, erroCodigo: string | null, totalRegistros?: number): Promise<ResultadoSync> => {
      const agora = deps.clock.now();
      await deps.estado.finalizar(execucaoId, {
        status,
        agora,
        duracaoMs: Math.max(0, agora.getTime() - inicio.getTime()),
        contadores,
        erroCodigo,
        totalRegistros,
      });
      return { execucaoId, status, contadores, erroCodigo };
    };

    let origem;
    try {
      origem = await deps.fonte.buscar();
    } catch (err) {
      const codigo = safeErrorCode(err, "ORIGEM_INDISPONIVEL");
      console.error(`${LOG} falha ao ler o legado: ${codigo}`);
      return fim("FALHA", codigo);
    }
    contadores.lidosOrigem = origem.length;

    let registros;
    try {
      const ddd = deps.dddPadrao();
      registros = deduplicarPorRegistro(origem).map((d) => paraRegistroEspelho(d, ddd));
    } catch (err) {
      // Sem isto a rodada rejeitaria sem `finalizar`: o lease ficaria preso até vencer e o erro real viraria LEASE_EXPIRADO.
      const codigo = safeErrorCode(err, "NORMALIZACAO_FALHOU");
      console.error(`${LOG} falha ao normalizar a leitura do legado: ${codigo}`);
      return fim("FALHA", codigo);
    }
    contadores.unicos = registros.length;

    try {
      const motivo = avaliarNovaCarga(await deps.reader.contar(), registros.length);
      if (motivo) {
        console.warn(`${LOG} rodada abortada (${motivo}): lidos=${registros.length}; o espelho atual foi mantido`);
        return fim("ABORTADO", motivo);
      }
      const escrita = await deps.writer.substituirTudo(registros, deps.clock.now());
      Object.assign(contadores, escrita);
    } catch (err) {
      if (err instanceof EspelhoOcupadoError) return fim("ABORTADO", err.code);
      const codigo = safeErrorCode(err, "ESCRITA_FALHOU");
      console.error(`${LOG} falha ao gravar o espelho: ${codigo}`);
      return fim("FALHA", codigo);
    }
    return fim("SUCESSO", null, registros.length);
  }

  /** Tenta o lease. Concedido => devolve `executar` (a rodada em si); o chamador decide se aguarda (job) ou não (HTTP 202). */
  async function iniciar(pedido: PedidoSync): Promise<InicioSync> {
    const agora = deps.clock.now();
    const cooldown = pedido.origem === "MANUAL" ? deps.manualCooldownMs() : 0;
    const lease = await deps.estado.adquirirLease({
      origem: pedido.origem,
      agora,
      leaseAte: new Date(agora.getTime() + deps.leaseMs),
      manualAntesDe: pedido.origem === "MANUAL" ? new Date(agora.getTime() - cooldown) : undefined,
      userId: pedido.userId ?? null,
      empresaId: pedido.empresaId ?? null,
    });
    if (!lease) {
      const estado = await deps.estado.ler();
      const ocupado = estado.leaseAte != null && estado.leaseAte.getTime() > agora.getTime();
      if (!ocupado && pedido.origem === "MANUAL" && estado.ultimoSyncManualEm) {
        const disponivelEm = new Date(estado.ultimoSyncManualEm.getTime() + cooldown);
        if (disponivelEm.getTime() > agora.getTime()) return { iniciado: false, motivo: "COOLDOWN", disponivelEm };
      }
      return { iniciado: false, motivo: "EM_ANDAMENTO" };
    }
    return { iniciado: true, execucaoId: lease.execucaoId, executar: () => rodar(lease.execucaoId, agora) };
  }

  /** Rodada completa (job/CLI): null quando outra rodada já está em curso. */
  async function sincronizar(pedido: PedidoSync): Promise<ResultadoSync | null> {
    const inicio = await iniciar(pedido);
    return inicio.iniciado ? inicio.executar() : null;
  }

  return { iniciar, sincronizar };
}

export type SincronizarDoadores = ReturnType<typeof createSincronizarDoadores>;

export type StatusSyncDeps = {
  estado: Pick<SyncEstadoRepository, "ler">;
  clock: Clock;
  /** Intervalo do sync agendado: o aviso de "desatualizado" liga depois de 2 intervalos sem sucesso. */
  intervaloMs: () => number;
  /** Teto de defasagem para a convocação (HEMOVIDA_SYNC_STALE_MAX_HORAS). */
  bloqueioMs: () => number;
  manualCooldownMs: () => number;
};

/** Status do espelho (tela) e frescor (gate da convocação), lidos do estado do sync. */
export function createStatusSync(deps: StatusSyncDeps) {
  const limites = () => ({ avisoMs: 2 * deps.intervaloMs(), bloqueioMs: deps.bloqueioMs() });

  async function frescor(): Promise<FrescorEspelho> {
    const estado = await deps.estado.ler();
    return avaliarFrescor(estado.ultimoSucessoEm, deps.clock.now(), limites());
  }

  async function status(): Promise<HemovidaSyncStatus> {
    const estado = await deps.estado.ler();
    const agora = deps.clock.now();
    const f = avaliarFrescor(estado.ultimoSucessoEm, agora, limites());
    const manualEm = estado.ultimoSyncManualEm ? estado.ultimoSyncManualEm.getTime() + deps.manualCooldownMs() : null;
    return {
      atualizadoEm: estado.ultimoSucessoEm?.toISOString() ?? null,
      defasagemSegundos: f.defasagemSegundos,
      desatualizado: f.desatualizado,
      convocacaoBloqueada: f.bloqueio != null,
      emAndamento: estado.leaseAte != null && estado.leaseAte.getTime() > agora.getTime(),
      ultimoStatus: estado.ultimoStatus,
      ultimoErroCodigo: estado.ultimoErroCodigo,
      totalDoadores: estado.totalRegistros,
      syncManualDisponivelEm: manualEm != null && manualEm > agora.getTime() ? new Date(manualEm).toISOString() : null,
    };
  }

  return { frescor, status };
}

export type StatusSync = ReturnType<typeof createStatusSync>;
