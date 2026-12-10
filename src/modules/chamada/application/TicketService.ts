import type { Prisma } from "@prisma/client";
import { db } from "../../../platform/db/prisma.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";
import { getStartOfToday } from "../domain/dateUtils";
import { broadcastUpdate } from "../infra/realtime/websocket";
import { TicketModel } from "../infra/Ticket";
import { TicketEventRecorder } from "./TicketEventRecorder.ts";
import { SCHEDULED_PRIORITY_CODE } from "../domain/types.ts";

export type Tx = Prisma.TransactionClient;

export interface CreateTicketInput {
  serviceId: number;
  unitId: number;
  isPriority: boolean;
  priorityType: string | null;
  totemId?: number | null;
  customerName?: string | null;
}

export class TicketServiceNotFoundError extends Error {
  constructor() {
    super("Service not found");
    this.name = "TicketServiceNotFoundError";
  }
}

const MS_PER_DAY = 86_400_000;

/**
 * Tipo de sistema "Agendado" (senha do check-in da Captação) é por empresa e a FK (empresa, code) de tickets exige que exista.
 * A Padrão o recebe na migration; empresas novas o ganham aqui, na 1ª senha agendada (INSERT ... ON CONFLICT DO NOTHING:
 * idempotente e sem abortar a transação em corrida).
 */
async function ensureScheduledPriorityType(tx: Tx) {
  await tx.priorityType.createMany({
    data: [{ empresaOperadoraId: currentEmpresaId(), name: "Agendado", description: "Doador com agendamento (check-in da captação)", emoji: "📅", code: SCHEDULED_PRIORITY_CODE, displayOrder: 100 }],
    skipDuplicates: true,
  });
}

/**
 * Cria a senha de forma atômica: o número (prefixo + contagem do dia + 1) é calculado sob
 * `pg_advisory_xact_lock(serviço, dia)`, liberado no commit/rollback da transação. Sem isso duas criações
 * simultâneas leem o mesmo count e geram números repetidos. O "dia" é o mesmo de `countByServiceToday`
 * (`getStartOfToday`, fuso do processo).
 *
 * Com `tx` participa da transação do chamador; sem `tx` abre uma própria. Efeitos externos (evento de histórico
 * e broadcast) NÃO rodam aqui: o chamador executa `afterCommit()` depois do commit (best-effort, nunca lança).
 */
export async function createTicket(input: CreateTicketInput, tx?: Tx) {
  if (!tx) return db().$transaction((inner) => createTicket(input, inner));

  const service = await tx.service.findUnique({ where: { id: input.serviceId }, select: { prefix: true, name: true } });
  if (!service) throw new TicketServiceNotFoundError();

  if (input.priorityType === SCHEDULED_PRIORITY_CODE) await ensureScheduledPriorityType(tx);

  const workflow = await tx.workflow.findFirst({ where: { serviceId: input.serviceId, isActive: true }, select: { id: true } });

  const dayKey = Math.floor(getStartOfToday().getTime() / MS_PER_DAY);
  // O id do serviço é único entre empresas (PK serial): o lock (serviço, dia) já é por empresa.
  await tx.$executeRaw`/* tenant-ok: advisory lock (serviço, dia), sem tabela */ SELECT pg_advisory_xact_lock(${input.serviceId}::int, ${dayKey}::int)`;

  const count = await TicketModel.countByServiceToday(input.serviceId, tx);
  const suffix = input.isPriority ? "P" : "";
  const ticketNumber = `${service.prefix}${String(count + 1).padStart(3, "0")}${suffix}`;

  const ticket = await TicketModel.create(
    {
      ticketNumber,
      serviceId: input.serviceId,
      unitId: input.unitId,
      isPriority: input.isPriority,
      priorityType: input.priorityType,
      status: "waiting",
      workflowId: workflow?.id ?? null,
      currentStep: workflow ? 1 : null,
      totemId: input.totemId ?? null,
      customerName: input.customerName ?? null,
    },
    tx,
  );

  const afterCommit = async () => {
    try {
      await TicketEventRecorder.record({ ticketId: ticket.id, eventType: "created", toStatus: "waiting", step: ticket.currentStep ?? null });
    } catch (err) {
      console.error("[TicketService] falha ao registrar evento created", err);
    }
    try {
      await broadcastUpdate(null, { type: "ticket_created", ticket });
    } catch (err) {
      console.error("[TicketService] falha ao notificar ticket_created", err);
    }
  };

  return { ticket, ticketNumber, serviceName: service.name, afterCommit };
}
