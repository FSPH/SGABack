/**
 * Portas do processamento das respostas do doador à convocação por WhatsApp (webhook da Evolution). Adapters Prisma em
 * infra/hemovida/convocacaoRespostaPrisma.ts; composição em infra/hemovida/convocacaoRespostaReal.ts.
 *
 * O webhook não tem empresa no contexto (a resposta chega de um telefone): a conversa é localizada pela chave do telefone (global por
 * desenho: no máximo UMA conversa aberta por chave) e TODA escrita leva a empresa da conversa encontrada, explícita.
 * As portas de repositório só existem dentro de `UnidadeDeTrabalho.transacao` (uma transação por mensagem recebida).
 */
import type { ConversaConvocacao, MotivoBloqueio, ResultadoInbox, TipoResposta } from "../domain/convocacaoConversa.ts";
import type { TipoPersonalizavel } from "../domain/convocacaoRespostaTexto.ts";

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
  /** Grava SÓ o hash do token do link de agendamento e a validade na conversa (mesma transação da mensagem). */
  gravarLink(conversa: Pick<ConversaPersistida, "id" | "empresaOperadoraId">, link: Pick<LinkEmitido, "tokenHash" | "expiraEm">): Promise<void>;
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
  /**
   * Revoga (zera hash e validade) o link de agendamento de TODAS as conversas da chave, de qualquer empresa: o bloqueio é do telefone,
   * então nenhum link já enviado a ele continua expondo o prefill (inclui a conversa CONFIRMADA anterior quando o PARAR cai noutra).
   */
  revogarLinks(telefoneChave: string): Promise<void>;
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
 * Link emitido para a resposta SIM: `url` (com o token em claro) só vai para o TEXTO da resposta (apagado no SENT/FAILED); o banco
 * recebe só `tokenHash` (sha256) e `expiraEm` (ConversaRepository.gravarLink, na transação da mensagem).
 */
export type LinkEmitido = { url: string; tokenHash: string; expiraEm: Date };

/**
 * Link de agendamento da resposta SIM (adapter real em infra/hemovida/linkAgendamentoReal.ts). A empresa é a da conversa (o webhook não
 * tem empresa no contexto).
 */
export interface LinkAgendamento {
  /** A agenda da convocação está convocável agora (e há links públicos)? `false` => resposta RESPOSTA_SIM_SEM_AGENDA. */
  disponibilidade(conversa: Pick<ConversaPersistida, "empresaOperadoraId" | "agendaId">): Promise<boolean>;
  /** Efeito EMITIR_LINK do domínio: gera o token e monta a URL. null = não deu para montar (cai na RESPOSTA_SIM_SEM_AGENDA). */
  emitir(conversa: ConversaPersistida, agora: Date): Promise<LinkEmitido | null>;
  /** Vitrine geral de agendas da empresa (texto da RESPOSTA_SIM_SEM_AGENDA); null sem links públicos configurados. */
  vitrine(empresaId: number): Promise<string | null>;
}

/** Prefill do agendamento pelo link da convocação: a conversa do token (hash) DENTRO da empresa, com o link ainda válido e não usado. */
export interface ConversaPorLinkReader {
  buscar(empresaId: number, tokenHash: string, agora: Date): Promise<{ registro: string; agendaSlug: string | null } | null>;
}

/** Textos customizados das respostas, por empresa (domain/hemovidaMensagemTemplate.ts); null = usa o padrão do código. */
export interface RespostaTemplateReader {
  /**
   * Texto da empresa para o tipo: template com {link} (RESPOSTA_SIM*) ou só o preâmbulo (tipos com sufixo fixo, acrescentado pelo
   * domínio em textoResposta).
   */
  personalizado(empresaId: number, tipo: TipoPersonalizavel): Promise<string | null>;
}
