/**
 * Texto das respostas automáticas da conversa de convocação (regra pura). Sem nome nem dado do doador (LGPD: o outbox guarda o texto
 * até o envio). A RESPOSTA_SIM ainda não leva o link: a fatia 4 (emissão do link de agendamento) passa o link para cá.
 */
import type { TipoResposta } from "./convocacaoConversa.ts";

const TEXTOS: Readonly<Record<TipoResposta, string>> = {
  RESPOSTA_SIM: "Obrigado por aceitar doar! Em instantes enviaremos o link para você escolher o melhor horário.",
  RESPOSTA_SIM_SEM_AGENDA:
    "Obrigado por aceitar doar! No momento não há horários disponíveis para agendamento; procure o hemocentro ou aguarde um novo contato.",
  RESPOSTA_NAO: "Tudo bem, obrigado por responder. Você quer continuar recebendo nossas convocações? Responda SIM ou NÃO.",
  PERMANENCIA_MANTIDA: "Combinado! Você continuará recebendo nossas convocações quando seu tipo sanguíneo for necessário.",
  REFORMULE: "Desculpe, não entendi. Responda SIM para doar, NÃO se não puder agora ou PARAR para não receber mais mensagens.",
  CONFIRMA_BLOQUEIO: "Pronto, você não receberá mais mensagens de convocação. Obrigado!",
};

export function textoResposta(tipo: TipoResposta): string {
  return TEXTOS[tipo];
}
