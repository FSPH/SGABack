/**
 * Portas da convocação de doadores por WhatsApp (adapters em infra/hemovida, composição em index.ts / controller).
 * Estoque e relógio reusam as portas do alerta de estoque.
 */
import type { EstadoConversa, FilaEnvio, TipoEnvio } from "../domain/convocacaoConversa.ts";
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
  /** Agenda do link da resposta SIM (já validada como convocável na empresa). */
  agendaId: number;
};

/**
 * Um envio de CONVOCACAO da fila: telefone e texto (com o primeiro nome) só vivem até SENT/FAILED/CANCELED. `telefoneChave` (HMAC do
 * telefone, ver TelefoneChaveHasher) fica depois do envio: liga o envio ao bloqueio e à conversa; null sem a chave HMAC configurada.
 */
export type NovoEnvio = { registro: string; telefone: string; texto: string; telefoneChave: string | null };

/** Resultado do criarLote: `id` null = nada gravado (todos os registros já convocados na janela por outra requisição). */
export type LoteCriado = { id: number | null; emCooldown: readonly string[] };

/** Linha reivindicada pelo worker (status já SENDING, attempts já incrementado). */
export type EnvioReivindicado = {
  id: number;
  registro: string;
  tipo: TipoEnvio;
  telefone: string | null;
  telefoneChave: string | null;
  texto: string | null;
  attempts: number;
};

/** Status dos envios de CONVOCACAO (as respostas automáticas da conversa não entram). */
export type ContadoresEnvio = Record<EnvioStatus, number>;

/** Estados das conversas da convocação (uma por envio de CONVOCACAO que chegou ao doador). */
export type ContadoresResposta = Record<EstadoConversa, number>;

export type ConvocacaoResumo = {
  id: number;
  tipoSanguineo: string;
  situacaoEstoque: string;
  quantidadeEstoque: number;
  modo: string;
  totalDestinatarios: number;
  createdAt: Date;
  /** Agenda do link (null nas convocações antigas). */
  agenda: { id: number; name: string } | null;
  contadores: ContadoresEnvio;
  respostas: ContadoresResposta;
};

/**
 * Envio no histórico: sem telefone nem texto (LGPD); lastError é só um código. `conversaEstado` só no envio de CONVOCACAO (estado da
 * conversa aberta por ele; null antes do SENT). Nunca o texto que o doador escreveu nem o motivo do bloqueio.
 */
export type EnvioHistorico = {
  id: number;
  registro: string;
  tipo: TipoEnvio;
  conversaEstado: EstadoConversa | null;
  status: string;
  attempts: number;
  lastError: string | null;
  sentAt: Date | null;
  createdAt: Date;
};

export type ConvocacaoDetalhe = ConvocacaoResumo & { template: string; envios: EnvioHistorico[] };

export type Pagina<T> = { data: T[]; total: number; page: number; pageSize: number; totalPages: number };

/** `fila`: CONVOCACAO (tipo = CONVOCACAO) ou RESPOSTA (respostas automáticas, tipo <> CONVOCACAO). */
export type ClaimOpts = { now: Date; staleBefore: Date; limit: number; maxAttempts: number; fila: FilaEnvio };

export interface ConvocacaoRepository {
  /**
   * Grava a convocação e os envios PENDING numa única transação. Serializa por doador (empresa + registro) e RECONFERE o cooldown
   * desde `cooldownDesde` dentro do lock: registro convocado por outra requisição concorrente sai em `emCooldown` (sem envio
   * duplicado). Se todos caírem no cooldown, nada é gravado e `id` vem null.
   */
  criarLote(convocacao: NovaConvocacao, envios: readonly NovoEnvio[], cooldownDesde: Date): Promise<LoteCriado>;
  /** Registros com envio de CONVOCACAO não falho desde `desde` (cooldown; respostas automáticas não contam). */
  convocadosDesde(empresaId: number, desde: Date): Promise<Set<string>>;
  listar(empresaId: number, page: number, pageSize: number): Promise<Pagina<ConvocacaoResumo>>;
  detalhe(id: number, empresaId: number): Promise<ConvocacaoDetalhe | null>;
  // ── Worker ──
  claim(empresaId: number, opts: ClaimOpts): Promise<EnvioReivindicado[]>;
  /** Enviados desde `since` + em envio, só da fila informada (cada fila tem o seu teto por hora). */
  countSentOrSendingSince(empresaId: number, since: Date, fila: FilaEnvio): Promise<number>;
  failExhaustedStale(empresaId: number, staleBefore: Date, maxAttempts: number, now: Date): Promise<number>;
  /**
   * SENT (apaga telefone/texto). Envio de CONVOCACAO com telefoneChave: na MESMA transação substitui (SUBSTITUIDA) a conversa aberta do
   * mesmo telefone, de qualquer empresa, e abre a conversa nova (AGUARDANDO_RESPOSTA) ligada ao envio.
   */
  marcarEnviado(id: number, now: Date): Promise<void>;
  marcarRetry(id: number, nextAttemptAt: Date, erro: string, now: Date): Promise<void>;
  marcarFalha(id: number, erro: string, now: Date): Promise<void>;
  /** CANCELED sem envio (contato bloqueado entre o enfileiramento e o envio); apaga telefone/texto. */
  marcarCancelado(id: number, erro: string, now: Date): Promise<void>;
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

/** Texto customizado da convocação por empresa (domain/hemovidaMensagemTemplate.ts); null = usa o padrão do código. */
export interface ConvocacaoTemplateReader {
  convocacao(empresaId: number): Promise<string | null>;
}
