/**
 * Convite das campanhas FECHADAS (audienceKind FECHADO_PARCEIRO): tipos e regras puras (sem banco, sem env, sem crypto).
 * O token e o hash vivem em infra/captacaoToken.ts; o fluxo (admin e público) em application/captacaoConvite.ts.
 */

export const CLOSED_AUDIENCE = "FECHADO_PARCEIRO";

/** A campanha é de público fechado (só entra quem tem o convite)? Fonte única da vitrine, do booking e do convite. */
export const isClosedAudience = (campaign: { audienceKind?: string | null } | null | undefined): boolean =>
  campaign?.audienceKind === CLOSED_AUDIENCE;

/** Instante de troca que entra na derivação do token (null = link original, nunca trocado => 0). Fonte única admin/público. */
export const inviteRotationMs = (campaign: { inviteRotatedAt?: Date | null } | null | undefined): number => campaign?.inviteRotatedAt?.getTime() ?? 0;

/** `<origem>/convite/<slug>?c=<token>` (o token é base64url: não precisa de escape). */
export const inviteUrl = (origin: string, slug: string, token: string): string => `${origin}/convite/${slug}?c=${token}`;

/** `<origem>/c/<código>`: leva à mesma página (o front resolve o código em GET /convite-curto/:code). */
export const inviteShortUrl = (origin: string, shortCode: string): string => `${origin}/c/${shortCode}`;

/**
 * Próximo instante de troca do convite. Entra na derivação do token (ms), então tem de ser ESTRITAMENTE maior que o anterior
 * (duas trocas no mesmo milissegundo ou relógio atrasado não podem repetir o token antigo).
 */
export function nextInviteRotation(now: Date, previous: Date | null): Date {
  const t = Math.floor(now.getTime());
  return new Date(previous && t <= previous.getTime() ? previous.getTime() + 1 : t);
}

/** Resposta do GET admin /campanhas/:id/convite. */
export type CampaignInviteDto = {
  /** Só campanha FECHADO_PARCEIRO tem convite; nas demais tudo abaixo vem nulo/false. */
  enabled: boolean;
  /** Null se a origem pública (CAPTACAO_PUBLIC_BASE_URL) não está configurada. */
  url: string | null;
  shortUrl: string | null;
  shortCode: string | null;
  /** Instante da última troca; null = link original. */
  rotatedAt: string | null;
  partnerName: string | null;
  /** O parceiro tem e-mail do coordenador (habilita "Enviar por e-mail"). */
  partnerEmailAvailable: boolean;
};

export type PublicInviteCampaign = {
  nome: string;
  slug: string;
  tipoAcao: string;
  periodo: { startsOn: string; endsOn: string };
  /** Fim da janela de inscrição (ISO); null = sem limite além do período. */
  inscricaoAte: string | null;
  /** Faixa etária efetiva; null = sem limite. */
  faixaEtaria: { min: number; max: number | null; acceptsMinors: boolean } | null;
  textoPublico: string | null;
  orientacoes: string | null;
  parceiro: { nome: string; logoUrl: string | null } | null;
};

/** Item da vitrine pública de agendas (mesmo formato de GET /agendas). */
export type PublicAgendaListItem = {
  slug: string;
  name: string;
  description: string | null;
  unit: { id: number; name: string } | null;
  service: { id: number; name: string } | null;
  /** Agrupamento da vitrine: tipo de ação da campanha (`campaign: true`) ou o atendimento regular (agenda sem campanha). */
  category: { name: string; description: string | null; campaign: boolean };
  /** Slots disponíveis e total nos próximos 14 dias; null quando não calculado. */
  availableSlots: { available: number; total: number } | null;
};

/** Estados da página do convite. REPLACED cobre também token inválido, slug inexistente e campanha não fechada (sem enumeração). */
export type PublicInviteResponse =
  | { state: "OK"; campaign: PublicInviteCampaign; agendas: PublicAgendaListItem[] }
  | { state: "REPLACED" }
  | { state: "CLOSED" };
