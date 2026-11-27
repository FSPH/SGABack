/**
 * Porta pública da Chamada (Facade). Único ponto pelo qual outros módulos (Captação) leem unidades/serviços,
 * emitem a senha do check-in, limpam o nome do doador nas senhas e resolvem nomes de operador.
 * Devolve DTOs próprios (nunca o model Prisma) e não expõe delegates nem tabelas da Chamada.
 *
 * Operações do check-in recebem a transação do chamador (`tx` obrigatório): a senha nasce na MESMA transação do
 * status do agendamento; os efeitos externos (evento de histórico + broadcast) ficam em `afterCommit`, que o
 * chamador executa depois do commit.
 */
import type { Prisma } from "@prisma/client";
import { OperatorDirectoryModel } from "../../../models/OperatorDirectory.ts";
import { ServiceModel } from "../../../models/Service.ts";
import { TicketModel } from "../../../models/Ticket.ts";
import { UnitModel } from "../../../models/Unit.ts";
import { createTicket } from "../../../services/TicketService.ts";
import { SCHEDULED_PRIORITY_CODE } from "../../../shared/types.ts";

export type Tx = Prisma.TransactionClient;

export type UnitRef = { id: number; name: string; isActive: boolean };
export type ServiceRef = { id: number; name: string; isActive: boolean; unitId: number | null };
export type NamesById = { units: Map<number, string>; services: Map<number, string> };

/** Senha emitida/encontrada, no formato que a Captação devolve (AttendanceTicket). */
export type IssuedTicket = {
  id: number;
  ticketNumber: string;
  isPriority: boolean;
  priorityType: string | null;
  serviceName: string;
};

export type ScheduledTicketRequest = { unitId: number; serviceId: number; customerName: string | null };
export type ScheduledTicketIssue = { ticket: IssuedTicket; afterCommit: () => Promise<void> };

/** Tamanho máximo de cada UPDATE de limpeza de nome (lista IN). */
export const CLEAR_NAMES_BATCH = 1000;

export interface ChamadaPort {
  findUnit(id: number): Promise<UnitRef | null>;
  findService(id: number): Promise<ServiceRef | null>;
  namesOf(unitIds: number[], serviceIds: number[]): Promise<NamesById>;
  issueScheduledTicket(input: ScheduledTicketRequest, tx: Tx): Promise<ScheduledTicketIssue>;
  findIssuedTicket(id: number, tx: Tx): Promise<IssuedTicket | null>;
  isServiceActive(serviceId: number, tx: Tx): Promise<boolean>;
  clearCustomerNames(ticketIds: number[], tx?: Tx): Promise<number>;
  clearCustomerNamesCreatedBefore(cutoff: Date, ticketIds: number[], tx?: Tx): Promise<number>;
  findOperatorName(id: number): Promise<string | null>;
}

const chunks = (ids: number[]) => {
  const unique = [...new Set(ids)];
  const out: number[][] = [];
  for (let i = 0; i < unique.length; i += CLEAR_NAMES_BATCH) out.push(unique.slice(i, i + CLEAR_NAMES_BATCH));
  return out;
};

async function clearInBatches(ticketIds: number[], tx: Tx | undefined, createdBefore?: Date) {
  let cleared = 0;
  for (const batch of chunks(ticketIds)) cleared += await TicketModel.clearCustomerNames(batch, tx, createdBefore);
  return cleared;
}

export const chamada: ChamadaPort = {
  async findUnit(id) {
    const unit = await UnitModel.findById(id);
    return unit ? { id: unit.id, name: unit.name, isActive: unit.isActive } : null;
  },

  async findService(id) {
    const service = await ServiceModel.findById(id);
    return service ? { id: service.id, name: service.name, isActive: service.isActive, unitId: service.unitId } : null;
  },

  async namesOf(unitIds, serviceIds) {
    const [units, services] = await Promise.all([UnitModel.namesByIds(unitIds), ServiceModel.namesByIds(serviceIds)]);
    return { units, services };
  },

  async issueScheduledTicket(input, tx) {
    const created = await createTicket(
      {
        serviceId: input.serviceId,
        unitId: input.unitId,
        isPriority: true,
        priorityType: SCHEDULED_PRIORITY_CODE,
        customerName: input.customerName,
      },
      tx,
    );
    return {
      ticket: {
        id: created.ticket.id,
        ticketNumber: created.ticketNumber,
        isPriority: true,
        priorityType: SCHEDULED_PRIORITY_CODE,
        serviceName: created.serviceName,
      },
      afterCommit: created.afterCommit,
    };
  },

  async findIssuedTicket(id, tx) {
    const t = await TicketModel.findWithServiceName(id, tx);
    return t
      ? { id: t.id, ticketNumber: t.ticketNumber, isPriority: t.isPriority, priorityType: t.priorityType, serviceName: t.service?.name ?? "" }
      : null;
  },

  async isServiceActive(serviceId, tx) {
    return (await ServiceModel.findById(serviceId, tx))?.isActive === true;
  },

  clearCustomerNames(ticketIds, tx) {
    return clearInBatches(ticketIds, tx);
  },

  clearCustomerNamesCreatedBefore(cutoff, ticketIds, tx) {
    return clearInBatches(ticketIds, tx, cutoff);
  },

  findOperatorName(id) {
    return OperatorDirectoryModel.findName(id);
  },
};
