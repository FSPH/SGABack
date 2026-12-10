/**
 * DTOs das respostas PÚBLICAS (sem login: totem, acompanhamento, painel). Só o que as telas consomem (SGAFront: pages/Totem.tsx,
 * pages/WorkflowManager.tsx, services/ticketService.ts); campos internos (empresaOperadoraId, SLA, timestamps, colunas camelCase cruas)
 * nunca saem por aqui. Campo novo exposto => decisão explícita neste arquivo (publicDto.test.ts trava o formato).
 */
import type { Service, Ticket } from "@prisma/client";

export type PublicServiceDto = {
  id: number;
  name: string;
  prefix: string;
  color: string | null;
  unit_id: number | null;
  is_active: 0 | 1;
  allow_normal: boolean;
  priority_criteria: string | null;
};

export function toPublicServiceDto(s: Pick<Service, "id" | "name" | "prefix" | "color" | "unitId" | "isActive" | "allowNormal" | "priorityCriteria">): PublicServiceDto {
  return {
    id: s.id,
    name: s.name,
    prefix: s.prefix,
    color: s.color,
    unit_id: s.unitId,
    is_active: s.isActive ? 1 : 0,
    allow_normal: s.allowNormal,
    priority_criteria: s.priorityCriteria,
  };
}

export type PublicCreatedTicketDto = { id: number; ticketNumber: string; ticket_number: string; status: string; createdAt: Date | null };

/** Senha recém-emitida no totem: só identificação e número (a tela imprime/gera QR com isso). */
export function toPublicCreatedTicketDto(t: Pick<Ticket, "id" | "ticketNumber" | "status" | "createdAt">): PublicCreatedTicketDto {
  return { id: t.id, ticketNumber: t.ticketNumber, ticket_number: t.ticketNumber, status: t.status, createdAt: t.createdAt ?? null };
}
