/**
 * Portas do processamento das respostas do doador à convocação por WhatsApp (webhook da Evolution). Adapters Prisma em
 * infra/hemovida/convocacaoRespostaPrisma.ts; composição em infra/hemovida/convocacaoRespostaReal.ts.
 *
 * O webhook não tem empresa no contexto (a resposta chega de um telefone): a conversa é localizada pela chave do telefone (global por
 * desenho: no máximo UMA conversa aberta por chave) e TODA escrita leva a empresa da conversa encontrada, explícita.
 * As portas de repositório só existem dentro de `UnidadeDeTrabalho.transacao` (uma transação por mensagem recebida).
 */
import type { ConversaConvocacao, MotivoBloqueio, ResultadoInbox, TipoResposta } from "../domain/convocacaoConversa.ts";

/** Conversa persistida + o que o caso de uso precisa para responder (sem nome/telefone do doador). */
export type ConversaPersistida = {
  id: number;
  empresaOperadoraId: number;
  convocacaoId: number;
  registro: string;
  /** Agenda da convocação (link da resposta SIM); null nas convocações antigas. */
  agendaId: number | null;
  respondidaEm: Date | null;
  encerradaEm: Date | null;
  conversa: ConversaConvocacao;
};

export type AtualizacaoConversa = {
  conversa: ConversaConvocacao;
  respondidaEm: Date | null;
  encerradaEm: Date | null;
  agora: Date;
};

export interface ConversaRepository {
  /**
   * Conversa ABERTA (AGUARDANDO_RESPOSTA ou RECUSADA/PENDENTE, ver `conversaAberta`) de qualquer uma das chaves (atual + anteriores
   * da rotação), com a linha travada até o fim da transação (duas mensagens do mesmo telefone não transicionam em paralelo).
   */
  buscarAberta(chaves: readonly string[]): Promise<ConversaPersistida | null>;
  /** Conversa mais recente (qualquer estado) criada desde `desde`: só para o PARAR sem conversa aberta saber empresa/convocação. */
  buscarRecente(chaves: readonly string[], desde: Date): Promise<ConversaPersistida | null>;
  salvar(id: number, atualizacao: AtualizacaoConversa): Promise<void>;
}

export interface InboundIdempotencia {
  jaProcessada(hash: string): Promise<boolean>;
  /**
   * Registra a mensagem na inbox (atômico com o resto da transação). Devolve o id da linha, ou `null` se outra entrega da MESMA
   * mensagem registrou primeiro (corrida entre reentregas: o chamador trata como DUPLICADO).
   */
  registrar(hash: string, resultado: ResultadoInbox, recebidaEm: Date): Promise<bigint | null>;
}

export type NovaRespostaEnvio = {
  empresaOperadoraId: number;
  convocacaoId: number;
  registro: string;
  tipo: TipoResposta;
  /** Dígitos do remetente (o envio leva para o mesmo número que respondeu); apagado no SENT/FAILED pelo worker. */
  telefone: string;
  telefoneChave: string;
  conversaId: number;
  origemInboundId: bigint;
  texto: string;
};

export interface EnvioRespostaRepository {
  /** Enfileira a resposta automática (PENDING) em hemovida_convocacao_envio; o convocacaoWorker envia. */
  enfileirar(envio: NovaRespostaEnvio): Promise<void>;
}

export interface BloqueioContatoRepository {
  /** Bloqueio GLOBAL do telefone. Idempotente (já bloqueado => nada muda). Devolve `true` se o bloqueio é novo. */
  bloquear(telefoneChave: string, chaveVersao: number, motivo: MotivoBloqueio): Promise<boolean>;
  /** Cancela (CANCELED) os envios ainda PENDING para o telefone, de QUALQUER empresa (quem pediu para parar não recebe de ninguém). */
  cancelarPendentes(telefoneChave: string): Promise<void>;
}

/**
 * Consulta (fora da transação do webhook) do bloqueio global de contato: usada pela seleção da convocação e pelo worker antes de cada
 * envio. Tabela global (sem empresa).
 */
export interface ConsultaBloqueioContato {
  /** Quais das chaves (HMAC do telefone, atuais e anteriores da rotação) estão bloqueadas. */
  bloqueadas(chaves: readonly string[]): Promise<Set<string>>;
}

export type RepositoriosResposta = {
  conversas: ConversaRepository;
  inbox: InboundIdempotencia;
  envios: EnvioRespostaRepository;
  bloqueios: BloqueioContatoRepository;
};

export interface UnidadeDeTrabalho {
  /** Executa `fn` numa única transação (tudo ou nada). */
  transacao<T>(fn: (repos: RepositoriosResposta) => Promise<T>): Promise<T>;
}

export type ChaveTelefone = { chave: string; versao: number };

/** Chave do telefone é obrigatória para o webhook: sem HEMOVIDA_CONTATO_HMAC_KEY a rota responde 503. */
export class ContatoHmacNaoConfiguradoError extends Error {
  constructor() {
    super("HEMOVIDA_CONTATO_HMAC_KEY não configurada");
    this.name = "ContatoHmacNaoConfiguradoError";
  }
}

export interface TelefoneChaveHasher {
  /** A chave HMAC está configurada? (o webhook responde 503 sem ela, mesmo para mensagens que seriam descartadas). */
  configurado(): boolean;
  /**
   * Chave NOVA (sempre com a chave HMAC atual) do telefone em qualquer formato; `null` se o número não normaliza como celular BR.
   * Lança ContatoHmacNaoConfiguradoError sem a chave HMAC.
   */
  calcularChave(telefoneDigitos: string): ChaveTelefone | null;
  /** Chaves para BUSCA: a atual primeiro e, se houver, a da chave HMAC anterior (rotação). Vazio se o número não normaliza. */
  chavesBusca(telefoneDigitos: string): string[];
}

/**
 * Link de agendamento da resposta SIM. Nesta fatia é um stub (infra/hemovida/linkAgendamentoStub.ts): a fatia 4 liga a agenda da
 * convocação (agendaId) e emite o link (token com hash em hemovida_convocacao_conversa.link_token_hash).
 */
export interface LinkAgendamento {
  /** Há vaga/agenda para oferecer? `false` => resposta RESPOSTA_SIM_SEM_AGENDA. */
  disponibilidade(agendaId: number | null): Promise<boolean>;
  /** Efeito EMITIR_LINK do domínio (dentro da mesma transação). */
  emitir(conversa: ConversaPersistida, agora: Date): Promise<void>;
}
