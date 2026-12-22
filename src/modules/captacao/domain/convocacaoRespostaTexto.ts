/**
 * Texto das respostas automáticas da conversa de convocação (regra pura). Sem nome nem dado do doador (LGPD: o outbox guarda o texto
 * até o envio e o apaga no SENT/FAILED).
 * `link`: na RESPOSTA_SIM é o link de agendamento (com o token da convocação: só existe neste texto, nunca em claro no banco); na
 * RESPOSTA_SIM_SEM_AGENDA é a vitrine geral de agendas da empresa. Sem link (links públicos não configurados) => texto sem URL.
 * RESPOSTA_SIM com link é personalizável por empresa (hemovidaMensagemTemplate.ts, variável {link}); o resto do texto é fixo.
 */
import { fillTemplate } from "./captacaoEmailTemplate.ts";
import { LINK_VALIDADE_DIAS } from "./convocacaoAgenda.ts";
import type { TipoResposta } from "./convocacaoConversa.ts";

const TEXTOS: Readonly<Record<TipoResposta, string>> = {
  RESPOSTA_SIM: "Obrigado por aceitar doar! Procure o hemocentro para agendar o melhor dia e horário para a sua doação.",
  RESPOSTA_SIM_SEM_AGENDA:
    "Obrigado por aceitar doar! No momento não há horários disponíveis para agendamento; procure o hemocentro ou aguarde um novo contato.",
  RESPOSTA_NAO: "Tudo bem, obrigado por responder. Você quer continuar recebendo nossas convocações? Responda SIM ou NÃO.",
  PERMANENCIA_MANTIDA: "Combinado! Você continuará recebendo nossas convocações quando seu tipo sanguíneo for necessário.",
  REFORMULE: "Desculpe, não entendi. Responda SIM para doar, NÃO se não puder agora ou PARAR para não receber mais mensagens.",
  CONFIRMA_BLOQUEIO: "Pronto, você não receberá mais mensagens de convocação. Obrigado!",
};

/** Padrão de RESPOSTA_SIM com link (`template` do caller = null/ausente). */
export const TEMPLATE_RESPOSTA_SIM_COM_LINK =
  `Obrigado por aceitar doar! Escolha o melhor dia e horário para a sua doação neste link (válido por ${LINK_VALIDADE_DIAS} dias): {link}\n` +
  "Este link é pessoal, não compartilhe.";

/** Textos com o link (só os tipos que levam URL). */
const COM_LINK: Readonly<Partial<Record<TipoResposta, (link: string, template?: string | null) => string>>> = {
  RESPOSTA_SIM: (link, template) => fillTemplate(template ?? TEMPLATE_RESPOSTA_SIM_COM_LINK, { link }),
  RESPOSTA_SIM_SEM_AGENDA: (link) =>
    `Obrigado por aceitar doar! A agenda desta convocação não está mais disponível, mas você pode escolher outra agenda aqui: ${link}`,
};

/** `templateRespostaSim`: texto customizado da empresa para RESPOSTA_SIM com link (null/ausente = TEMPLATE_RESPOSTA_SIM_COM_LINK). */
export function textoResposta(tipo: TipoResposta, link?: string | null, templateRespostaSim?: string | null): string {
  const comLink = link ? COM_LINK[tipo] : undefined;
  return comLink ? comLink(link!, templateRespostaSim) : TEXTOS[tipo];
}
