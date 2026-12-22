/**
 * Agenda da convocação por WhatsApp e o link de agendamento da resposta SIM (regras puras, sem I/O).
 *
 * Agenda CONVOCÁVEL = existe na empresa, está ACTIVE e, se for de campanha, a campanha não é de público fechado (o link da convocação não
 * leva o convite) e está oferecendo vagas agora (status/período/janela de inscrição: `campaignBlocksOffer`, a mesma regra da vitrine e do
 * POST de agendamento). Fonte única do disparo manual, da configuração automática (bloqueio), do job automático e da emissão do link.
 *
 * Link: `<origem pública>/#/agendar/<slug da agenda>?empresa=<slug da empresa>&cv=<token>`. O token (32 bytes base64url) só existe no
 * texto da mensagem; no banco fica o sha256 (hemovida_convocacao_conversa.link_token_hash) com validade de LINK_VALIDADE_DIAS.
 */
import { campaignBlocksOffer, type CampaignGate } from "./captacaoCampanha.ts";
import { isClosedAudience } from "./captacaoConvite.ts";

export const MOTIVOS_AGENDA_INDISPONIVEL = ["NAO_ENCONTRADA", "INATIVA", "CAMPANHA_FECHADA", "FORA_DA_JANELA"] as const;
export type MotivoAgendaIndisponivel = (typeof MOTIVOS_AGENDA_INDISPONIVEL)[number];

/** O que decide se a agenda é convocável (a campanha só com o gate de oferta e o público). */
export type AgendaConvocacaoGate = {
  status: string;
  campanha: (CampaignGate & { audienceKind?: string | null }) | null;
};

/**
 * Por que a agenda NÃO pode receber uma convocação agora (null = pode). `today` = data local no fuso da AGENDA; `now` = o instante.
 * Ordem: inexistente, inativa, campanha fechada, campanha fora do período/janela.
 */
export function motivoAgendaIndisponivel(agenda: AgendaConvocacaoGate | null, today: string, now: Date): MotivoAgendaIndisponivel | null {
  if (!agenda) return "NAO_ENCONTRADA";
  if (agenda.status !== "ACTIVE") return "INATIVA";
  if (isClosedAudience(agenda.campanha)) return "CAMPANHA_FECHADA";
  if (campaignBlocksOffer(agenda.campanha, today, now)) return "FORA_DA_JANELA";
  return null;
}

/** Mensagem do campo `agendaId` por motivo (sem dado pessoal; "não encontrada" vale também para agenda de outra empresa). */
export const MENSAGEM_AGENDA_INDISPONIVEL: Readonly<Record<MotivoAgendaIndisponivel, string>> = {
  NAO_ENCONTRADA: "Agenda não encontrada",
  INATIVA: "A agenda não está ativa",
  CAMPANHA_FECHADA: "A agenda é de uma campanha de público fechado",
  FORA_DA_JANELA: "A campanha da agenda não está com inscrições abertas agora",
};

/** Validade do link de agendamento enviado na resposta SIM. */
export const LINK_VALIDADE_DIAS = 7;
const DIA_MS = 24 * 60 * 60 * 1000;

export function expiracaoDoLink(agora: Date): Date {
  return new Date(agora.getTime() + LINK_VALIDADE_DIAS * DIA_MS);
}

/** Link da agenda com o token da convocação (o site lê `cv` e pede o prefill ao endpoint público). */
export function urlLinkConvocacao(origem: string, agendaSlug: string, empresaSlug: string, token: string): string {
  return `${origem}/#/agendar/${encodeURIComponent(agendaSlug)}?empresa=${encodeURIComponent(empresaSlug)}&cv=${encodeURIComponent(token)}`;
}

/** Vitrine geral de agendas da empresa (resposta SIM quando a agenda da convocação deixou de estar disponível). */
export function urlVitrineAgendas(origem: string, empresaSlug: string): string {
  return `${origem}/#/agendar?empresa=${encodeURIComponent(empresaSlug)}`;
}
