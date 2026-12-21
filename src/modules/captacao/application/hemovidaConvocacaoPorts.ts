/**
 * Portas da convocação de doadores por WhatsApp (adapters em infra/hemovida, composição em index.ts / controller).
 * Estoque e relógio reusam as portas do alerta de estoque.
 */
import type { ConvocacaoModo, ConvocacaoSituacao, DoadorConvocavel, EnvioStatus } from "../domain/hemovidaConvocacao.ts";

import type { EstoqueSanguineoRow } from "../domain/estoque.ts";

export type { Clock } from "./estoqueAlertaPorts.ts";

/** Estoque com as faixas DA EMPRESA da convocação (o alerta usa EstoqueReader, já ligado à empresa gestora). */
export interface EstoqueEmpresaReader {
  ler(empresaId: number): Promise<EstoqueSanguineoRow[]>;
}

export type NovaConvocacao = {
  empresaOperadoraId: number;
  tipoSanguineo: string;
  situacaoEstoque: ConvocacaoSituacao;
  quantidadeEstoque: number;
  modo: ConvocacaoModo;
  template: string;
  criadoPorUserId: number | null;
};

/** Um envio da fila: telefone e texto (com o primeiro nome) só vivem até SENT/FAILED. */
export type NovoEnvio = { registro: string; telefone: string; texto: string };

/** Linha reivindicada pelo worker (status já SENDING, attempts já incrementado). */
export type EnvioReivindicado = {
  id: number;
  registro: string;
  telefone: string | null;
  texto: string | null;
  attempts: number;
};

export type ContadoresEnvio = Record<EnvioStatus, number>;

export type ConvocacaoResumo = {
  id: number;
  tipoSanguineo: string;
  situacaoEstoque: string;
  quantidadeEstoque: number;
  modo: string;
  totalDestinatarios: number;
  createdAt: Date;
  contadores: ContadoresEnvio;
};

/** Envio no histórico: sem telefone nem texto (LGPD); lastError é só um código. */
export type EnvioHistorico = {
  id: number;
  registro: string;
  status: string;
  attempts: number;
  lastError: string | null;
  sentAt: Date | null;
  createdAt: Date;
};

export type ConvocacaoDetalhe = ConvocacaoResumo & { template: string; envios: EnvioHistorico[] };

export type Pagina<T> = { data: T[]; total: number; page: number; pageSize: number; totalPages: number };

export type ClaimOpts = { now: Date; staleBefore: Date; limit: number; maxAttempts: number };

export interface ConvocacaoRepository {
  /** Grava a convocação e os envios PENDING numa única transação. */
  criarLote(convocacao: NovaConvocacao, envios: readonly NovoEnvio[]): Promise<{ id: number }>;
  /** Registros com envio não falho desde `desde` (cooldown). */
  convocadosDesde(empresaId: number, desde: Date): Promise<Set<string>>;
  listar(empresaId: number, page: number, pageSize: number): Promise<Pagina<ConvocacaoResumo>>;
  detalhe(id: number, empresaId: number): Promise<ConvocacaoDetalhe | null>;
  // ── Worker ──
  claim(empresaId: number, opts: ClaimOpts): Promise<EnvioReivindicado[]>;
  countSentOrSendingSince(empresaId: number, since: Date): Promise<number>;
  failExhaustedStale(empresaId: number, staleBefore: Date, maxAttempts: number, now: Date): Promise<number>;
  marcarEnviado(id: number, now: Date): Promise<void>;
  marcarRetry(id: number, nextAttemptAt: Date, erro: string, now: Date): Promise<void>;
  marcarFalha(id: number, erro: string, now: Date): Promise<void>;
}

/**
 * Recorte de doadores pedido à leitura (o banco pré-filtra; a seleção do domínio continua decidindo cada motivo):
 * TODOS => tipos compatíveis aptos agora; SELECIONADOS => só os registros pedidos (os de fora viram NAO_ENCONTRADO/TIPO_INCOMPATIVEL).
 */
export type FiltroConvocaveis = { tipos: readonly string[]; apenasAptos: true } | { registros: readonly string[] };

/** Doadores da empresa (com telefone já normalizado e situação de retorno), lidos do espelho. */
export interface DoadoresReader {
  listar(empresaId: number, filtro: FiltroConvocaveis): Promise<DoadorConvocavel[]>;
}

/** Frescor do espelho de doadores: a convocação não usa dado velho demais (ou nunca sincronizado). */
export interface FrescorEspelhoReader {
  frescor(): Promise<{ bloqueio: "NUNCA" | "VENCIDO" | null }>;
}

/** Nome do hemocentro usado na mensagem (nome da empresa operadora). */
export interface HemocentroNomeReader {
  nome(empresaId: number): Promise<string>;
}
