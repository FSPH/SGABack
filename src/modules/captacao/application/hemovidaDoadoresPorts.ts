/**
 * Portas do espelho de doadores do Hemovida (adapters em infra/hemovida, composição em infra/hemovida/hemovidaDoadoresCompose.ts).
 * Segregadas por papel: o sync lê a fonte e escreve o espelho; a leitura (tela/convocação) só lê o espelho e os ajustes da empresa.
 */
import type { DoadorOrigem, RegistroEspelho } from "../domain/hemovidaDoador.ts";

export type { Clock } from "./estoqueAlertaPorts.ts";

/** Origem dos doadores elegíveis (SQL Server legado ou dados fictícios no modo demo). Pode lançar (legado fora do ar). */
export interface DoadoresFonte {
  buscar(): Promise<DoadorOrigem[]>;
}

export type ResultadoEscrita = { inseridos: number; atualizados: number; removidos: number; inalterados: number };

/** Erro do writer quando outra transação de escrita do espelho está em curso (advisory lock ocupado). */
export class EspelhoOcupadoError extends Error {
  readonly code = "ESPELHO_OCUPADO";
  constructor() {
    super("Outra escrita do espelho de doadores está em andamento");
    this.name = "EspelhoOcupadoError";
  }
}

export interface EspelhoWriter {
  /** Substitui o espelho inteiro numa transação: upsert por hash de conteúdo + remove quem não veio. Lança EspelhoOcupadoError. */
  substituirTudo(registros: readonly RegistroEspelho[], agora: Date): Promise<ResultadoEscrita>;
}

/**
 * Pré-filtro do banco (sempre um SUPERCONJUNTO do resultado: o filtro exato roda na aplicação depois de aplicar os ajustes).
 * proximaAte inclusivo / proximaApos exclusivo (YYYY-MM-DD); semProxima inclui quem não tem próxima doação.
 * `sempreIncluir`: registros que entram mesmo fora de busca/ddd (telefone ajustado pela empresa muda o texto/DDD).
 */
export type FiltroEspelho = {
  tipos?: readonly string[];
  registros?: readonly string[];
  proximaAte?: string;
  proximaApos?: string;
  semProxima?: boolean;
  busca?: string;
  ddd?: string;
  sempreIncluir?: readonly string[];
};

export interface EspelhoReader {
  contar(): Promise<number>;
  listar(filtro?: FiltroEspelho): Promise<RegistroEspelho[]>;
}

export type SyncOrigem = "AGENDADO" | "MANUAL" | "CLI";
export type SyncStatusFinal = "SUCESSO" | "FALHA" | "ABORTADO";

export type SyncEstado = {
  leaseAte: Date | null;
  ultimaTentativaEm: Date | null;
  ultimoSucessoEm: Date | null;
  ultimoStatus: SyncStatusFinal | null;
  ultimoErroCodigo: string | null;
  totalRegistros: number;
  falhasConsecutivas: number;
  ultimoSyncManualEm: Date | null;
};

export type ContadoresSync = ResultadoEscrita & { lidosOrigem: number; unicos: number };

export type PedidoLease = {
  origem: SyncOrigem;
  agora: Date;
  leaseAte: Date;
  /** Só no MANUAL: o lease só é concedido se o último sync manual for anterior a este instante (cooldown entre réplicas). */
  manualAntesDe?: Date;
  userId?: number | null;
  empresaId?: number | null;
};

export type FimExecucao = {
  status: SyncStatusFinal;
  agora: Date;
  duracaoMs: number;
  contadores: Partial<ContadoresSync>;
  erroCodigo: string | null;
  /** Total do espelho depois da rodada (só no SUCESSO). */
  totalRegistros?: number;
};

export interface SyncEstadoRepository {
  /** UPDATE condicional atômico (lease livre/vencido + cooldown manual) + abre a execução EM_ANDAMENTO. null = não concedido. */
  adquirirLease(pedido: PedidoLease): Promise<{ execucaoId: bigint } | null>;
  /** Fecha a execução e o estado (só se ela ainda for a atual) e libera o lease. */
  finalizar(execucaoId: bigint, fim: FimExecucao): Promise<void>;
  ler(): Promise<SyncEstado>;
  /** Apaga o log das execuções iniciadas antes de `antesDe` (retenção). */
  limparExecucoes(antesDe: Date): Promise<number>;
}

/** Ajustes de telefone e contatos DA EMPRESA (tabelas escopadas). */
export interface AjustesReader {
  ajustesTelefone(empresaId: number): Promise<Map<string, string>>;
  contatos(empresaId: number): Promise<Map<string, { contatadoEm: Date }>>;
}
