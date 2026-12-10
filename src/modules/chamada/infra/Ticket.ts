import { Prisma } from "@prisma/client";
import { db } from "../../../platform/db/prisma.ts";
import { getStartOfToday } from "../domain/dateUtils";
import { TicketEventRecorder } from "../application/TicketEventRecorder.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";

const OPEN_STATUSES = ["waiting", "called", "paused", "in_service"];
const LOST_CHUNK_SIZE = 500;

export class TicketModel {
  static async findWaitingToday() {
    const startOfDay = getStartOfToday();
    return db().ticket.findMany({
      where: { 
        status: "waiting",
        createdAt: { gte: startOfDay }
      },
      orderBy: [{ isPriority: "desc" }, { createdAt: "asc" }],
      include: { service: true },
      take: 200,
    });
  }

  static async findById(id: number) {
    return db().ticket.findUnique({
      where: { id },
      include: { service: true, unit: true, room: true }
    });
  }

  /** Senha com o nome do serviço (na transação do chamador). */
  static async findWithServiceName(id: number, client: Prisma.TransactionClient = db()) {
    return client.ticket.findUnique({ where: { id }, include: { service: { select: { name: true } } } });
  }

  /**
   * Zera `customer_name` das senhas `ids` (só as que ainda têm nome; `createdBefore` restringe às criadas antes
   * do corte). Devolve quantas linhas mudaram. Sem lote aqui: o chamador fatia a lista.
   */
  static async clearCustomerNames(ids: number[], client: Prisma.TransactionClient = db(), createdBefore?: Date): Promise<number> {
    if (ids.length === 0) return 0;
    const age = createdBefore ? Prisma.sql`AND "createdAt" < ${createdBefore}` : Prisma.empty;
    return Number(
      await client.$executeRaw`
      UPDATE "tickets" SET "customer_name" = NULL
      WHERE "customer_name" IS NOT NULL ${age}
        AND "empresa_operadora_id" = ${currentEmpresaId()}
        AND "id" IN (${Prisma.join(ids)})`,
    );
  }

  static async countByServiceToday(serviceId: number, tx?: Prisma.TransactionClient) {
    const startOfDay = getStartOfToday();
    return (tx ?? db()).ticket.count({
      where: { 
        serviceId, 
        createdAt: { gte: startOfDay } 
      },
    });
  }

  static async create(data: any, tx?: Prisma.TransactionClient) {
    return (tx ?? db()).ticket.create({
      data
    });
  }

  /**
   * Transição atômica: só grava se a senha ainda está em um dos status de origem (UPDATE condicional).
   * `extraWhere` acrescenta condições (ex.: `roomId`, `calledAt` lido) ao UPDATE.
   * Retorna false quando outra requisição já mudou o status (o chamador responde 409 sem gravar evento).
   */
  static async updateStatusIf(
    id: number,
    allowedFrom: string[],
    status: string,
    additionalData: any = {},
    extraWhere: Prisma.TicketWhereInput = {},
  ): Promise<boolean> {
    const { count } = await db().ticket.updateMany({
      where: { ...extraWhere, id, status: { in: allowedFrom } },
      data: { ...additionalData, status }, // status por último: additionalData nunca o sobrescreve
    });
    return count === 1;
  }

  /**
   * Marca como perdidas as senhas de dias anteriores ainda abertas e grava o evento 'lost' (um por senha
   * efetivamente alterada). Evento best-effort e em lote, DEPOIS do update: nunca lança por causa dele.
   */
  static async markOldAsLost() {
    const startOfToday = getStartOfToday();
    const prisma = db();
    const open = await prisma.ticket.findMany({
      where: { status: { in: OPEN_STATUSES }, createdAt: { lt: startOfToday } },
      select: { id: true, status: true, roomId: true, operatorId: true, currentStep: true },
    });
    if (open.length === 0) return { count: 0 };

    let count = 0;
    for (let i = 0; i < open.length; i += LOST_CHUNK_SIZE) {
      const chunk = open.slice(i, i + LOST_CHUNK_SIZE);
      const ids = chunk.map((t) => t.id);
      const result = await prisma.ticket.updateMany({
        where: { id: { in: ids }, status: { in: OPEN_STATUSES } },
        data: { status: "perdida" },
      });
      count += result.count;
      if (result.count > 0) await TicketModel.recordLostEvents(chunk);
    }
    return { count };
  }

  /**
   * Grava 'lost' para as senhas do lote que de fato estão 'perdida' e ainda sem evento 'lost'. Best-effort:
   * roda DEPOIS do update commitado, então nunca lança (falha => só aviso, sem PII).
   * Limitação residual: sem unique em ticket_events (sem migration), duas chamadas concorrentes que passem
   * pelo filtro ao mesmo tempo ainda podem duplicar o evento; o filtro só reduz a janela.
   */
  private static async recordLostEvents(chunk: Array<{
    id: number; status: string; roomId: number | null; operatorId: number | null; currentStep: number | null;
  }>) {
    try {
      const prisma = db();
      const ids = chunk.map((t) => t.id);
      // Só as que de fato viraram 'perdida' (uma operadora pode ter encerrado entre a leitura e o update).
      const lost = await prisma.ticket.findMany({ where: { id: { in: ids }, status: "perdida" }, select: { id: true } });
      const candidates = new Set<number>((lost ?? []).map((t) => t.id));
      if (candidates.size === 0) return;
      const already = await prisma.ticketEvent.findMany({
        where: { ticketId: { in: [...candidates] }, eventType: "lost" },
        select: { ticketId: true },
      });
      for (const e of already ?? []) candidates.delete(e.ticketId);
      await TicketEventRecorder.recordMany(
        chunk.filter((t) => candidates.has(t.id)).map((t) => ({
          ticketId: t.id, eventType: "lost" as const, roomId: t.roomId, operatorId: null,
          fromStatus: t.status, toStatus: "perdida", step: t.currentStep ?? 1, reason: "day_rollover",
        }))
      );
    } catch (e) {
      console.warn(`[TicketModel] eventos 'lost' não gravados: ${e instanceof Error ? e.name : "erro"}`);
    }
  }
}
