import type { BillingInvoice } from "@prisma/client";
import type { FaturaRecord, FaturaRepository } from "../application/ports.ts";
import type { FaturaStripe, StatusFatura } from "../domain/stripeModelos.ts";
import type { Db } from "./prismaDb.ts";

const toRecord = (r: BillingInvoice): FaturaRecord => ({
  stripeInvoiceId: r.stripeInvoiceId, status: r.status as StatusFatura, amountDueCents: r.amountDueCents, amountPaidCents: r.amountPaidCents,
  currency: r.currency, dueDate: r.dueDate, paidAt: r.paidAt, periodStart: r.periodStart, periodEnd: r.periodEnd, hostedInvoiceUrl: r.hostedInvoiceUrl,
});

/** billing_invoices: valores em centavos exatamente como o Stripe os devolveu. */
export class PrismaFaturaRepository implements FaturaRepository {
  constructor(private readonly db: Db) {}

  async aplicar(contaId: number, assinaturaId: number | null, snap: FaturaStripe, at: Date): Promise<boolean> {
    const existente = await this.db.billingInvoice.findUnique({ where: { stripeInvoiceId: snap.id }, select: { id: true, contaId: true, stripeUpdatedAt: true } });
    if (existente && existente.contaId !== contaId) throw new Error("fatura pertence a outra conta");
    if (existente?.stripeUpdatedAt && at.getTime() < existente.stripeUpdatedAt.getTime()) return false;
    const data = {
      subscriptionId: assinaturaId, status: snap.status, amountDueCents: snap.amountDueCents, amountPaidCents: snap.amountPaidCents, currency: snap.currency,
      dueDate: snap.dueDate, paidAt: snap.paidAt, periodStart: snap.periodStart, periodEnd: snap.periodEnd, hostedInvoiceUrl: snap.hostedInvoiceUrl,
      livemode: snap.livemode, stripeUpdatedAt: at,
    };
    if (existente) await this.db.billingInvoice.update({ where: { id: existente.id }, data });
    else await this.db.billingInvoice.create({ data: { ...data, contaId, stripeInvoiceId: snap.id } });
    return true;
  }

  async listar(contaId: number, limite: number): Promise<FaturaRecord[]> {
    const rows = await this.db.billingInvoice.findMany({ where: { contaId, status: { not: "draft" } }, orderBy: [{ periodEnd: { sort: "desc", nulls: "last" } }, { id: "desc" }], take: limite });
    return rows.map(toRecord);
  }

  async abertas(contaId: number): Promise<FaturaRecord[]> {
    const rows = await this.db.billingInvoice.findMany({ where: { contaId, status: "open" }, orderBy: { id: "asc" } });
    return rows.map(toRecord);
  }

  async porStripeId(stripeInvoiceId: string): Promise<FaturaRecord | null> {
    const r = await this.db.billingInvoice.findUnique({ where: { stripeInvoiceId } });
    return r ? toRecord(r) : null;
  }
}
