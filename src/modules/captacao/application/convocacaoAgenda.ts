/**
 * Agenda da convocação por WhatsApp (caso de uso compartilhado): a regra "agenda convocável" (domain/convocacaoAgenda.ts) aplicada às
 * agendas DA EMPRESA, com "hoje" no fuso de cada agenda. Fonte única do disparo manual (422 AGENDA_INDISPONIVEL), da lista de agendas do
 * diálogo, da configuração automática (bloqueio), do job automático e do link da resposta SIM.
 * A busca é sempre escopada pela empresa: agenda de outra empresa é indistinguível de agenda inexistente (NAO_ENCONTRADA).
 */
import type { CampaignGate } from "../domain/captacaoCampanha.ts";
import {
  MENSAGEM_AGENDA_INDISPONIVEL,
  motivoAgendaIndisponivel,
  type MotivoAgendaIndisponivel,
} from "../domain/convocacaoAgenda.ts";
import { CaptacaoError } from "./captacaoErrors.ts";
import { toLocal } from "./captacaoSlots.ts";
import type { Clock } from "./estoqueAlertaPorts.ts";

const DEFAULT_TIMEZONE = "America/Sao_Paulo";

/** Agenda vista pela convocação (só o que a regra e as telas precisam). */
export type AgendaConvocacao = {
  id: number;
  slug: string;
  name: string;
  status: string;
  timezone: string | null;
  /** Nome da unidade (lista do diálogo). */
  unidade: string | null;
  campanha: (CampaignGate & { audienceKind: string | null; nome: string }) | null;
};

/** Leitura das agendas da empresa (adapter Prisma em infra/hemovida/agendaConvocacaoPrisma.ts). */
export interface AgendasConvocacaoReader {
  /** A agenda `id` SE for da empresa (senão null). */
  buscar(empresaId: number, id: number): Promise<AgendaConvocacao | null>;
  /** Agendas ACTIVE da empresa, por nome. */
  listarAtivas(empresaId: number): Promise<AgendaConvocacao[]>;
}

export type VerificacaoAgenda = { agenda: AgendaConvocacao | null; motivo: MotivoAgendaIndisponivel | null };

export interface AgendaConvocavel {
  /** Agenda + motivo de indisponibilidade (null = convocável). `agendaId` null => NAO_ENCONTRADA. */
  verificar(empresaId: number, agendaId: number | null): Promise<VerificacaoAgenda>;
  /** A agenda convocável, ou 422 AGENDA_INDISPONIVEL. */
  exigir(empresaId: number, agendaId: number): Promise<AgendaConvocacao>;
  /** Só as agendas convocáveis agora. */
  listar(empresaId: number): Promise<AgendaConvocacao[]>;
}

/** 422 com o campo e o motivo (o mesmo corpo para agenda inexistente e de outra empresa). */
export function agendaIndisponivel(motivo: MotivoAgendaIndisponivel): CaptacaoError {
  return new CaptacaoError(
    422,
    "AGENDA_INDISPONIVEL",
    "A agenda escolhida não pode receber convocações agora",
    { agendaId: MENSAGEM_AGENDA_INDISPONIVEL[motivo] },
    { motivo },
  );
}

export function createAgendaConvocavel(deps: { reader: AgendasConvocacaoReader; clock: Clock }): AgendaConvocavel {
  const motivo = (agenda: AgendaConvocacao | null, now: Date) =>
    motivoAgendaIndisponivel(agenda, toLocal(now, agenda?.timezone ?? DEFAULT_TIMEZONE).date, now);

  async function verificar(empresaId: number, agendaId: number | null): Promise<VerificacaoAgenda> {
    const agenda = agendaId == null ? null : await deps.reader.buscar(empresaId, agendaId);
    return { agenda, motivo: motivo(agenda, deps.clock.now()) };
  }

  return {
    verificar,
    async exigir(empresaId, agendaId) {
      const r = await verificar(empresaId, agendaId);
      if (r.motivo || !r.agenda) throw agendaIndisponivel(r.motivo ?? "NAO_ENCONTRADA");
      return r.agenda;
    },
    async listar(empresaId) {
      const now = deps.clock.now();
      return (await deps.reader.listarAtivas(empresaId)).filter((a) => motivo(a, now) === null);
    },
  };
}
