/**
 * Conversa de convocação por WhatsApp (agregado; máquina de estados pura, sem I/O). Cada resposta do doador, já classificada
 * (`classificarResposta`), vira um evento; `transicionar` devolve a conversa NOVA (nunca muta a recebida) e os efeitos que a
 * aplicação executa (responder, emitir link de agendamento, bloquear o contato, cancelar envios pendentes).
 *
 * Conversa ABERTA = AGUARDANDO_RESPOSTA ou RECUSADA com permanência PENDENTE (a pergunta "quer continuar recebendo?").
 * Invariante: `permanencia` só existe (não nula) quando o estado é RECUSADA; qualquer outro estado leva `permanencia = null`
 * (o banco tem o CHECK equivalente).
 *
 * Ordem de avaliação (a mais simples que respeita a tabela):
 *  1. PARAR vence tudo: em qualquer estado (aberta, expirada ou já encerrada) bloqueia o contato. A expiração implícita não é
 *     gravada antes porque o estado final é BLOQUEADA de qualquer jeito (marcar EXPIRADA e logo depois BLOQUEADA não muda nada).
 *  2. Conversa encerrada (não aberta): ignora o turno (sem mudança, sem efeitos).
 *  3. Prazo vencido (agora > expiraEm): aplica a expiração e NÃO processa a classificação deste turno.
 *  4. Tabela do estado aberto.
 */
import type { Classificacao } from "./respostaDoador.ts";

export const ESTADOS_CONVERSA = ["AGUARDANDO_RESPOSTA", "CONFIRMADA", "RECUSADA", "BLOQUEADA", "EXPIRADA", "SUBSTITUIDA"] as const;
export type EstadoConversa = (typeof ESTADOS_CONVERSA)[number];

/** Só relevante quando estado === "RECUSADA". */
export const PERMANENCIAS = ["PENDENTE", "MANTIDO", "EXPIRADO"] as const;
export type Permanencia = (typeof PERMANENCIAS)[number];

export const TIPOS_RESPOSTA = [
  "RESPOSTA_SIM",
  "RESPOSTA_SIM_SEM_AGENDA",
  "RESPOSTA_NAO",
  "PERMANENCIA_MANTIDA",
  "REFORMULE",
  "REFORMULE_PERMANENCIA",
  "CONFIRMA_BLOQUEIO",
] as const;
export type TipoResposta = (typeof TIPOS_RESPOSTA)[number];

/** Tipos de envio do outbox (hemovida_convocacao_envio.tipo): a convocação em si + as respostas automáticas. */
export const TIPOS_ENVIO = ["CONVOCACAO", ...TIPOS_RESPOSTA] as const;
export type TipoEnvio = (typeof TIPOS_ENVIO)[number];

/**
 * Filas do worker do outbox, na ORDEM de prioridade de cada rodada: primeiro as respostas automáticas (o doador está esperando,
 * teto anti-loop próprio) e depois a convocação (teto por hora da convocação). Cooldown e contato (hemovida_contato) só valem para
 * a CONVOCACAO.
 */
export const FILAS_ENVIO = ["RESPOSTA", "CONVOCACAO"] as const;
export type FilaEnvio = (typeof FILAS_ENVIO)[number];

export function filaDoEnvio(tipo: TipoEnvio): FilaEnvio {
  return tipo === "CONVOCACAO" ? "CONVOCACAO" : "RESPOSTA";
}

/**
 * O envio respeita o bloqueio do contato? Todos, menos a confirmação do próprio bloqueio (CONFIRMA_BLOQUEIO é enfileirada DEPOIS
 * de bloquear e cancelar os pendentes, e precisa chegar a quem pediu para parar).
 */
export function respeitaBloqueio(tipo: TipoEnvio): boolean {
  return tipo !== "CONFIRMA_BLOQUEIO";
}

/** Prazo para o doador responder à convocação (expira_em da conversa aberta no SENT). */
export const PRAZO_RESPOSTA_HORAS = 72;
const HORA_MS = 60 * 60 * 1000;

/** Conversa NOVA aberta quando a convocação chega ao doador (SENT): aguardando resposta por PRAZO_RESPOSTA_HORAS. */
export function abrirConversa(agora: Date): ConversaConvocacao {
  return {
    estado: "AGUARDANDO_RESPOSTA",
    permanencia: null,
    reformulacoes: 0,
    expiraEm: new Date(agora.getTime() + PRAZO_RESPOSTA_HORAS * HORA_MS),
  };
}

/**
 * Estado gravado numa conversa ABERTA do mesmo telefone quando uma convocação nova (de qualquer empresa) chega a ele: a resposta
 * passa a valer só para a convocação mais recente (no máximo uma conversa aberta por telefone).
 */
export const CONVERSA_SUBSTITUIDA = { estado: "SUBSTITUIDA", permanencia: null } as const satisfies Pick<ConversaConvocacao, "estado" | "permanencia">;

/** Motivos do bloqueio global de contato (hemovida_bloqueio_contato.motivo). MANUAL = feito pelo admin, fora da conversa. */
export const MOTIVOS_BLOQUEIO = ["PARAR", "RECUSA", "MANUAL"] as const;
export type MotivoBloqueio = (typeof MOTIVOS_BLOQUEIO)[number];

/** Resultado do processamento de uma mensagem recebida (hemovida_whatsapp_inbox.resultado). */
export const RESULTADOS_INBOX = ["PROCESSADO", "IGNORADO"] as const;
export type ResultadoInbox = (typeof RESULTADOS_INBOX)[number];

/** Quantas vezes a conversa pede para o doador reformular uma resposta não reconhecida. */
export const MAX_REFORMULACOES = 1;

export type Efeito =
  | { tipo: "ENVIAR_RESPOSTA"; resposta: TipoResposta }
  | { tipo: "EMITIR_LINK" }
  | { tipo: "BLOQUEAR_CONTATO"; motivo: "PARAR" | "RECUSA" }
  | { tipo: "CANCELAR_PENDENTES" };

export type ConversaConvocacao = {
  estado: EstadoConversa;
  permanencia: Permanencia | null;
  reformulacoes: number;
  expiraEm: Date;
};

export type EventoResposta = { classificacao: Classificacao; agora: Date; agendaDisponivel: boolean };
export type Transicao = { conversa: ConversaConvocacao; efeitos: Efeito[] };

export function conversaAberta(c: Pick<ConversaConvocacao, "estado" | "permanencia">): boolean {
  return c.estado === "AGUARDANDO_RESPOSTA" || (c.estado === "RECUSADA" && c.permanencia === "PENDENTE");
}

const responder = (resposta: TipoResposta): Efeito => ({ tipo: "ENVIAR_RESPOSTA", resposta });

function bloquear(conversa: ConversaConvocacao, motivo: "PARAR" | "RECUSA"): Transicao {
  return {
    conversa: { ...conversa, estado: "BLOQUEADA", permanencia: null },
    efeitos: [{ tipo: "BLOQUEAR_CONTATO", motivo }, { tipo: "CANCELAR_PENDENTES" }, responder("CONFIRMA_BLOQUEIO")],
  };
}

function expirar(conversa: ConversaConvocacao): Transicao {
  const expirada: ConversaConvocacao =
    conversa.estado === "RECUSADA" ? { ...conversa, permanencia: "EXPIRADO" } : { ...conversa, estado: "EXPIRADA", permanencia: null };
  return { conversa: expirada, efeitos: [] };
}

/**
 * O pedido para reformular segue a pergunta em aberto: na RECUSADA (só chega aqui com permanência PENDENTE) a pergunta é a de
 * permanência, então REFORMULE_PERMANENCIA (continuar recebendo); senão, a da convocação (REFORMULE: doar).
 */
function reformular(conversa: ConversaConvocacao): Transicao {
  if (conversa.reformulacoes >= MAX_REFORMULACOES) return { conversa: { ...conversa }, efeitos: [] };
  const resposta: TipoResposta = conversa.estado === "RECUSADA" ? "REFORMULE_PERMANENCIA" : "REFORMULE";
  return { conversa: { ...conversa, reformulacoes: conversa.reformulacoes + 1 }, efeitos: [responder(resposta)] };
}

export function transicionar(conversa: ConversaConvocacao, evento: EventoResposta): Transicao {
  const { classificacao, agora, agendaDisponivel } = evento;

  if (classificacao === "PARAR") return bloquear(conversa, "PARAR");
  if (!conversaAberta(conversa)) return { conversa: { ...conversa }, efeitos: [] };
  if (agora.getTime() > conversa.expiraEm.getTime()) return expirar(conversa);
  if (classificacao === "INDEFINIDO") return reformular(conversa);

  if (conversa.estado === "AGUARDANDO_RESPOSTA") {
    if (classificacao === "SIM") {
      return {
        conversa: { ...conversa, estado: "CONFIRMADA", permanencia: null },
        efeitos: agendaDisponivel ? [{ tipo: "EMITIR_LINK" }, responder("RESPOSTA_SIM")] : [responder("RESPOSTA_SIM_SEM_AGENDA")],
      };
    }
    return { conversa: { ...conversa, estado: "RECUSADA", permanencia: "PENDENTE" }, efeitos: [responder("RESPOSTA_NAO")] };
  }

  // RECUSADA + PENDENTE: a pergunta de permanência.
  if (classificacao === "SIM") return { conversa: { ...conversa, permanencia: "MANTIDO" }, efeitos: [responder("PERMANENCIA_MANTIDA")] };
  return bloquear(conversa, "RECUSA");
}
