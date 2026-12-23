/**
 * Texto das respostas automáticas da conversa de convocação (regra pura). Sem nome nem dado do doador (LGPD: o outbox guarda o texto
 * até o envio e o apaga no SENT/FAILED).
 * `link`: na RESPOSTA_SIM é o link de agendamento (com o token da convocação: só existe neste texto, nunca em claro no banco); na
 * RESPOSTA_SIM_SEM_AGENDA é a vitrine geral de agendas da empresa. Sem link (links públicos não configurados) => texto fixo sem URL.
 * Personalizáveis por empresa (hemovidaMensagemTemplate.ts), dois formatos:
 *  - COM LINK (RESPOSTA_SIM, RESPOSTA_SIM_SEM_AGENDA): texto livre com {link}; só vale quando há link (sem link => texto fixo, nunca
 *    um {link} literal).
 *  - PREÂMBULO + SUFIXO FIXO (RESPOSTA_NAO, PERMANENCIA_MANTIDA, CONFIRMA_BLOQUEIO): a empresa troca só o preâmbulo; o sufixo é sempre
 *    acrescentado. Ele carrega o que não pode ser invertido nem escondido: o sentido de SIM/NÃO da pergunta de permanência (o
 *    bloqueio por NÃO é global), a instrução do PARAR e o aviso de que o bloqueio foi feito.
 * Os pedidos de reformular (REFORMULE, REFORMULE_PERMANENCIA) são sempre fixos.
 */
import { fillTemplate } from "./captacaoEmailTemplate.ts";
import { LINK_VALIDADE_DIAS } from "./convocacaoAgenda.ts";
import type { TipoResposta } from "./convocacaoConversa.ts";

/** Pergunta de permanência sempre acrescentada ao preâmbulo (padrão ou personalizado) da RESPOSTA_NAO (não editável). */
export const SUFIXO_RESPOSTA_NAO_FIXO =
  "Você quer continuar recebendo nossas convocações? Responda SIM para continuar ou NÃO para parar de receber.";

/** Instrução de saída sempre acrescentada à PERMANENCIA_MANTIDA (não editável). */
export const SUFIXO_PERMANENCIA_MANTIDA_FIXO = "Se mudar de ideia, responda PARAR para não receber mais.";

/** Aviso do bloqueio sempre acrescentado à CONFIRMA_BLOQUEIO (não editável; mesmo texto para bloqueio por PARAR ou por recusa). */
export const SUFIXO_CONFIRMA_BLOQUEIO_FIXO = "Você não receberá mais mensagens de convocação.";

/** Tipos "preâmbulo + sufixo fixo": o preâmbulo padrão (a parte que a empresa pode trocar) e o sufixo que sempre fecha o texto. */
const PREAMBULO_E_SUFIXO = {
  RESPOSTA_NAO: { preambulo: "Tudo bem, obrigado por responder.", sufixo: SUFIXO_RESPOSTA_NAO_FIXO },
  PERMANENCIA_MANTIDA: {
    preambulo: "Combinado! Você continuará recebendo nossas convocações quando seu tipo sanguíneo for necessário.",
    sufixo: SUFIXO_PERMANENCIA_MANTIDA_FIXO,
  },
  CONFIRMA_BLOQUEIO: { preambulo: "Pronto, obrigado!", sufixo: SUFIXO_CONFIRMA_BLOQUEIO_FIXO },
} as const satisfies Partial<Record<TipoResposta, { preambulo: string; sufixo: string }>>;
type TipoComSufixo = keyof typeof PREAMBULO_E_SUFIXO;

/** Padrão de RESPOSTA_SIM com link (sem personalização). */
export const TEMPLATE_RESPOSTA_SIM_COM_LINK =
  `Obrigado por aceitar doar! Escolha o melhor dia e horário para a sua doação neste link (válido por ${LINK_VALIDADE_DIAS} dias): {link}\n` +
  "Este link é pessoal, não compartilhe.";

/** Padrão de RESPOSTA_SIM_SEM_AGENDA com a vitrine geral de agendas (sem personalização). */
export const TEMPLATE_RESPOSTA_SIM_SEM_AGENDA_COM_LINK =
  "Obrigado por aceitar doar! A agenda desta convocação não está mais disponível, mas você pode escolher outra agenda aqui: {link}";

/** Tipos que levam URL: o template (padrão) usado quando há link. */
const TEMPLATES_COM_LINK = {
  RESPOSTA_SIM: TEMPLATE_RESPOSTA_SIM_COM_LINK,
  RESPOSTA_SIM_SEM_AGENDA: TEMPLATE_RESPOSTA_SIM_SEM_AGENDA_COM_LINK,
} as const satisfies Partial<Record<TipoResposta, string>>;
type TipoComLink = keyof typeof TEMPLATES_COM_LINK;

/** Tipos de resposta que a empresa pode personalizar. */
export type TipoPersonalizavel = TipoComLink | TipoComSufixo;

const temSufixo = (tipo: TipoResposta): tipo is TipoComSufixo => Object.hasOwn(PREAMBULO_E_SUFIXO, tipo);
const temLink = (tipo: TipoResposta): tipo is TipoComLink => Object.hasOwn(TEMPLATES_COM_LINK, tipo);

export function ehPersonalizavel(tipo: TipoResposta): tipo is TipoPersonalizavel {
  return temSufixo(tipo) || temLink(tipo);
}

/** Única montagem dos tipos com sufixo: preâmbulo (da empresa ou o padrão) + quebra de linha + sufixo fixo. */
const montarComSufixo = (tipo: TipoComSufixo, preambulo: string | null): string =>
  `${preambulo ?? PREAMBULO_E_SUFIXO[tipo].preambulo}\n${PREAMBULO_E_SUFIXO[tipo].sufixo}`;

/** Textos sem link (e os sem personalização). Os tipos com sufixo usam a mesma montagem do personalizado, com o preâmbulo padrão. */
const TEXTOS: Readonly<Record<TipoResposta, string>> = {
  RESPOSTA_SIM: "Obrigado por aceitar doar! Procure o hemocentro para agendar o melhor dia e horário para a sua doação.",
  RESPOSTA_SIM_SEM_AGENDA:
    "Obrigado por aceitar doar! No momento não há horários disponíveis para agendamento; procure o hemocentro ou aguarde um novo contato.",
  RESPOSTA_NAO: montarComSufixo("RESPOSTA_NAO", null),
  PERMANENCIA_MANTIDA: montarComSufixo("PERMANENCIA_MANTIDA", null),
  REFORMULE: "Desculpe, não entendi. Responda SIM para doar, NÃO se não puder agora ou PARAR para não receber mais mensagens.",
  // a pergunta em aberto é a de permanência: repete o mesmo sentido de SIM/NÃO, sem falar de doação
  REFORMULE_PERMANENCIA: `Desculpe, não entendi.\n${SUFIXO_RESPOSTA_NAO_FIXO}`,
  CONFIRMA_BLOQUEIO: montarComSufixo("CONFIRMA_BLOQUEIO", null),
};

/** Textos personalizados da empresa (null/ausente/vazio = padrão do código). Cada um só vale para o seu tipo. */
export type TextosPersonalizados = Partial<Record<TipoPersonalizavel, string | null>>;

/**
 * `personalizados[tipo]`: nos tipos com link, o texto da empresa (variável {link}), usado só quando há link; nos tipos com sufixo, o
 * preâmbulo da empresa (sem variáveis), sempre seguido de quebra de linha + sufixo fixo.
 */
export function textoResposta(tipo: TipoResposta, link?: string | null, personalizados: TextosPersonalizados = {}): string {
  const personalizado = (ehPersonalizavel(tipo) && personalizados[tipo]) || null;
  if (link && temLink(tipo)) return fillTemplate(personalizado ?? TEMPLATES_COM_LINK[tipo], { link });
  if (temSufixo(tipo)) return montarComSufixo(tipo, personalizado);
  return TEXTOS[tipo];
}

/**
 * Modelo de um tipo personalizável, das MESMAS constantes do envio: `padrao` é o que a empresa troca (template com {link} ou o
 * preâmbulo padrão) e `sufixoFixo` o que sempre é acrescentado (null nos tipos com link).
 */
export function modeloResposta(tipo: TipoPersonalizavel): { padrao: string; sufixoFixo: string | null } {
  if (temSufixo(tipo)) return { padrao: PREAMBULO_E_SUFIXO[tipo].preambulo, sufixoFixo: PREAMBULO_E_SUFIXO[tipo].sufixo };
  return { padrao: TEMPLATES_COM_LINK[tipo], sufixoFixo: null };
}
