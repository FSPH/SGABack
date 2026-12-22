/**
 * Convocação automática de doadores (admin): liga/desliga, DDD prioritário, a agenda do link da resposta SIM e os parâmetros da fila
 * (tipo chamado, prioridade por frequência/recência, teto por convocação, cooldown). Só o administrador chega
 * aqui (guard `sistema.notificacoes.gerir`). Auditoria: só NOMES de campos. Ao LIGAR não se envia nada na hora: o próximo ciclo do job
 * de estoque (a cada ~5 min) já convoca os tipos que estiverem críticos.
 * Agenda: ligada exige agenda (400 sem ela); a agenda escolhida precisa ser CONVOCÁVEL na empresa (422 AGENDA_INDISPONIVEL, a mesma regra
 * do disparo manual). `bloqueio` diz por que o job NÃO convocaria agora (sem agenda / agenda que deixou de ser convocável).
 */
import { db } from "../../../platform/db/prisma.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";
import { isWhatsAppEnabled } from "../../../platform/whatsapp/whatsapp.ts";
import {
  ConvocacaoAutoInputSchema,
  agendaEfetivaErro,
  changedConvocacaoAutoFields,
  configEfetiva,
  type ConvocacaoAutoConfig,
  type TipoAlvo,
} from "../domain/convocacaoAutomatica.ts";
import { CaptacaoConvocacaoAutomaticaModel as Model } from "../infra/CaptacaoConvocacaoAutomatica.ts";
import { agendaConvocavel } from "../infra/hemovida/agendaConvocacaoPrisma.ts";
import type { Actor } from "./captacaoAgendaAdmin.ts";
import { audit } from "./captacaoAudit.ts";
import { parseOrThrow, validationError } from "./captacaoErrors.ts";
import type { AgendaConvocacao } from "./convocacaoAgenda.ts";

export const BLOQUEIOS_CONVOCACAO_AUTO = ["AGENDA_AUSENTE", "AGENDA_INDISPONIVEL"] as const;
export type BloqueioConvocacaoAuto = (typeof BLOQUEIOS_CONVOCACAO_AUTO)[number];

export type ConvocacaoAutoDto = ConvocacaoAutoConfig & {
  agenda: { id: number; name: string; slug: string; status: string } | null;
  bloqueio: BloqueioConvocacaoAuto | null;
  /** Agendas convocáveis agora (o select da tela). */
  agendasElegiveis: Array<{ id: number; name: string }>;
  whatsappConfigured: boolean;
};

/** O que o job automático precisa saber (lido no tenant da empresa). */
export type EstadoConvocacaoAuto = {
  enabled: boolean;
  agendaId: number | null;
  bloqueio: BloqueioConvocacaoAuto | null;
  /** Quem chamar (ausente = EXATO) e o teto da convocação (ausente = teto do sistema). */
  tipoAlvo?: TipoAlvo;
  maxDestinatarios?: number;
};

async function agendaEBloqueio(agendaId: number | null): Promise<{ agenda: AgendaConvocacao | null; bloqueio: BloqueioConvocacaoAuto | null }> {
  if (agendaId == null) return { agenda: null, bloqueio: "AGENDA_AUSENTE" };
  const { agenda, motivo } = await agendaConvocavel.verificar(currentEmpresaId(), agendaId);
  return { agenda, bloqueio: motivo ? "AGENDA_INDISPONIVEL" : null };
}

/** Estado para o job: ligada? com qual agenda? bloqueada por quê? */
export async function estadoConvocacaoAuto(): Promise<EstadoConvocacaoAuto> {
  const { enabled, agendaId, tipoAlvo, maxDestinatarios } = await Model.get();
  if (!enabled) return { enabled, agendaId, bloqueio: null, tipoAlvo, maxDestinatarios };
  return { enabled, agendaId, bloqueio: (await agendaEBloqueio(agendaId)).bloqueio, tipoAlvo, maxDestinatarios };
}

async function toDto(c: ConvocacaoAutoConfig): Promise<ConvocacaoAutoDto> {
  const [{ agenda, bloqueio }, elegiveis] = await Promise.all([agendaEBloqueio(c.agendaId), agendaConvocavel.listar(currentEmpresaId())]);
  return {
    ...c,
    agenda: agenda ? { id: agenda.id, name: agenda.name, slug: agenda.slug, status: agenda.status } : null,
    bloqueio,
    agendasElegiveis: elegiveis.map((a) => ({ id: a.id, name: a.name })),
    whatsappConfigured: isWhatsAppEnabled(),
  };
}

export async function getConvocacaoAuto(): Promise<ConvocacaoAutoDto> {
  return toDto(await Model.get());
}

export async function updateConvocacaoAuto(body: unknown, actor: Actor): Promise<ConvocacaoAutoDto> {
  const input = parseOrThrow(ConvocacaoAutoInputSchema, body);
  const { updatedAt: _ignored, ...current } = await Model.get();
  const next = configEfetiva(current, input);
  const semAgenda = agendaEfetivaErro(next);
  if (semAgenda) throw validationError({ agendaId: semAgenda });
  // Agenda nova (ou a salva, ao ligar) precisa ser convocável na empresa; desligar mantendo a agenda salva não revalida.
  const agendaNova = input.agendaId !== undefined && input.agendaId !== current.agendaId;
  if (next.agendaId != null && (next.enabled || agendaNova)) await agendaConvocavel.exigir(currentEmpresaId(), next.agendaId);

  const fields = changedConvocacaoAutoFields(current, next);
  if (fields.length > 0) {
    await db().$transaction(async (tx) => {
      await Model.save(next, actor.userId, actor.now, tx);
      await audit("UPDATE_CONVOCACAO_AUTOMATICA", actor.userId, actor.now, [{ details: { fields } }], tx);
    });
  }
  return toDto(await Model.get());
}
