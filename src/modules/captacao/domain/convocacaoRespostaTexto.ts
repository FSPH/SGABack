/**
 * Texto das respostas automáticas da conversa de convocação (regra pura). Sem nome nem dado do doador (LGPD: o outbox guarda o texto
 * até o envio e o apaga no SENT/FAILED).
 * `link`: na RESPOSTA_SIM é o link de agendamento (com o token da convocação: só existe neste texto, nunca em claro no banco); na
 * RESPOSTA_SIM_SEM_AGENDA é a vitrine geral de agendas da empresa. Sem link (links públicos não configurados) => texto sem URL.
 * Personalizáveis por empresa (hemovidaMensagemTemplate.ts): RESPOSTA_SIM com link (variável {link}) e o PREÂMBULO da RESPOSTA_NAO
 * (sem variáveis). A pergunta de permanência da RESPOSTA_NAO é sempre fixa (SUFIXO_RESPOSTA_NAO_FIXO): ela define o que SIM/NÃO
 * significam e o bloqueio por NÃO é global (vale para todas as empresas), então nenhuma empresa pode inverter ou esconder esse sentido.
 * O resto do texto é fixo.
 */
import { fillTemplate } from "./captacaoEmailTemplate.ts";
import { LINK_VALIDADE_DIAS } from "./convocacaoAgenda.ts";
import type { TipoResposta } from "./convocacaoConversa.ts";

/** Preâmbulo padrão da RESPOSTA_NAO (a parte que a empresa pode trocar). */
const PREAMBULO_RESPOSTA_NAO_PADRAO = "Tudo bem, obrigado por responder.";

/** Pergunta de permanência sempre acrescentada ao preâmbulo (padrão ou personalizado) da RESPOSTA_NAO (não editável). */
export const SUFIXO_RESPOSTA_NAO_FIXO =
  "Você quer continuar recebendo nossas convocações? Responda SIM para continuar ou NÃO para parar de receber.";

/** Única montagem da RESPOSTA_NAO: preâmbulo (padrão ou da empresa) + quebra de linha + pergunta fixa. */
const montarRespostaNao = (preambulo: string): string => `${preambulo}\n${SUFIXO_RESPOSTA_NAO_FIXO}`;

const TEXTOS: Readonly<Record<TipoResposta, string>> = {
  RESPOSTA_SIM: "Obrigado por aceitar doar! Procure o hemocentro para agendar o melhor dia e horário para a sua doação.",
  RESPOSTA_SIM_SEM_AGENDA:
    "Obrigado por aceitar doar! No momento não há horários disponíveis para agendamento; procure o hemocentro ou aguarde um novo contato.",
  // padrão sem personalização: mesmo formato do personalizado, só com o preâmbulo padrão
  RESPOSTA_NAO: montarRespostaNao(PREAMBULO_RESPOSTA_NAO_PADRAO),
  PERMANENCIA_MANTIDA:
    "Combinado! Você continuará recebendo nossas convocações quando seu tipo sanguíneo for necessário. Se mudar de ideia, responda PARAR para não receber mais.",
  REFORMULE: "Desculpe, não entendi. Responda SIM para doar, NÃO se não puder agora ou PARAR para não receber mais mensagens.",
  CONFIRMA_BLOQUEIO: "Pronto, você não receberá mais mensagens de convocação. Obrigado!",
};

/** Padrão de RESPOSTA_SIM com link (`template` do caller = null/ausente). */
export const TEMPLATE_RESPOSTA_SIM_COM_LINK =
  `Obrigado por aceitar doar! Escolha o melhor dia e horário para a sua doação neste link (válido por ${LINK_VALIDADE_DIAS} dias): {link}\n` +
  "Este link é pessoal, não compartilhe.";

/** Textos personalizados da empresa (null/ausente = padrão do código). Cada um só vale para o seu tipo. */
export type TextosPersonalizados = { respostaSim?: string | null; respostaNao?: string | null };

/** Textos com o link (só os tipos que levam URL). */
const COM_LINK: Readonly<Partial<Record<TipoResposta, (link: string, personalizados: TextosPersonalizados) => string>>> = {
  RESPOSTA_SIM: (link, { respostaSim }) => fillTemplate(respostaSim ?? TEMPLATE_RESPOSTA_SIM_COM_LINK, { link }),
  RESPOSTA_SIM_SEM_AGENDA: (link) =>
    `Obrigado por aceitar doar! A agenda desta convocação não está mais disponível, mas você pode escolher outra agenda aqui: ${link}`,
};

/**
 * `personalizados.respostaSim`: texto da empresa para RESPOSTA_SIM com link (null/ausente = TEMPLATE_RESPOSTA_SIM_COM_LINK).
 * `personalizados.respostaNao`: preâmbulo da empresa para RESPOSTA_NAO, sem variáveis; o texto enviado é o preâmbulo + quebra de
 * linha + SUFIXO_RESPOSTA_NAO_FIXO (null/ausente/vazio = PREAMBULO_RESPOSTA_NAO_PADRAO, mesma montagem).
 */
export function textoResposta(tipo: TipoResposta, link?: string | null, personalizados: TextosPersonalizados = {}): string {
  const comLink = link ? COM_LINK[tipo] : undefined;
  if (comLink) return comLink(link!, personalizados);
  if (tipo === "RESPOSTA_NAO" && personalizados.respostaNao) return montarRespostaNao(personalizados.respostaNao);
  return TEXTOS[tipo];
}
