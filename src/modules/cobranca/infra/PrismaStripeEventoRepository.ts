import type { Prisma } from "@prisma/client";
import type { EventoFalho, EventoRegistrado, StatusEvento, StripeEventoRepository } from "../application/ports.ts";
import { eventoParaJson, type EventoStripe } from "../domain/stripeModelos.ts";
import { isPrismaCode, type Db } from "./prismaDb.ts";

/**
 * billing_stripe_events: inbox idempotente do webhook (stripe_event_id UNIQUE). O payload é o evento MINIMIZADO (eventoParaJson: ids, status, valores,
 * datas; sem e-mail/nome de cliente). Retenção: ver docs/cobranca.md.
 */
export class PrismaStripeEventoRepository implements StripeEventoRepository {
  constructor(private readonly db: Db) {}

  async registrar(evento: EventoStripe, status: "RECEIVED" | "IGNORED", motivo?: string): Promise<EventoRegistrado> {
    try {
      await this.db.billingStripeEvent.create({
        data: {
          stripeEventId: evento.id, type: evento.type, livemode: evento.livemode, status, payload: eventoParaJson(evento) as Prisma.InputJsonValue,
          processedAt: status === "IGNORED" ? new Date() : null, lastError: motivo ?? null,
        },
      });
      return { criado: true, status };
    } catch (e) {
      if (!isPrismaCode(e, "P2002")) throw e;
      const existente = await this.db.billingStripeEvent.findUnique({ where: { stripeEventId: evento.id }, select: { status: true } });
      return { criado: false, status: (existente?.status ?? "RECEIVED") as StatusEvento };
    }
  }

  async iniciarTentativa(stripeEventId: string): Promise<void> {
    await this.db.billingStripeEvent.update({ where: { stripeEventId }, data: { attempts: { increment: 1 } } });
  }

  async marcar(stripeEventId: string, status: "PROCESSED" | "FAILED" | "IGNORED", erro: string | null, at: Date): Promise<void> {
    await this.db.billingStripeEvent.update({
      where: { stripeEventId },
      data: { status, processedAt: status === "FAILED" ? null : at, lastError: erro },
    });
  }

  async listarFalhos(limite: number): Promise<EventoFalho[]> {
    const rows = await this.db.billingStripeEvent.findMany({ where: { status: "FAILED" }, orderBy: { receivedAt: "asc" }, take: limite, select: { stripeEventId: true, payload: true } });
    return rows.map((r) => ({ stripeEventId: r.stripeEventId, payload: r.payload }));
  }
}
