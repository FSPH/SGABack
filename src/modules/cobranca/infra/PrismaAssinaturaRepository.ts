import type { Prisma } from "@prisma/client";
import type { AssinaturaDetalhe, AssinaturaRepository, ItemResolvido } from "../application/ports.ts";
import { statusVigente } from "../domain/assinatura.ts";
import type { AssinaturaStripe } from "../domain/stripeModelos.ts";
import type { Db } from "./prismaDb.ts";

const COM_ITENS = {
  items: { include: { module: { select: { code: true, nome: true } }, price: { select: { amountCents: true } } }, orderBy: { moduleId: "asc" } },
} satisfies Prisma.BillingSubscriptionInclude;
type Row = Prisma.BillingSubscriptionGetPayload<{ include: typeof COM_ITENS }>;

const toDetalhe = (r: Row): AssinaturaDetalhe => ({
  id: r.id, stripeSubscriptionId: r.stripeSubscriptionId, status: r.status, collectionMethod: r.collectionMethod,
  currentPeriodStart: r.currentPeriodStart, currentPeriodEnd: r.currentPeriodEnd, trialEnd: r.trialEnd, cancelAtPeriodEnd: r.cancelAtPeriodEnd,
  canceledAt: r.canceledAt, stripeUpdatedAt: r.stripeUpdatedAt,
  itens: r.items.map((i) => ({
    moduloId: i.moduleId, moduloCode: i.module.code, moduloNome: i.module.nome, precoId: i.priceId, amountCents: i.price.amountCents,
    stripeItemId: i.stripeSubscriptionItemId, stripePriceId: i.stripePriceId, quantity: i.quantity, pendingRemovalAt: i.pendingRemovalAt,
  })),
});

/** billing_subscriptions + billing_subscription_items. Toda leitura/escrita é por conta (contaId explícito). */
export class PrismaAssinaturaRepository implements AssinaturaRepository {
  constructor(private readonly db: Db) {}

  async atual(contaId: number): Promise<AssinaturaDetalhe | null> {
    const rows = await this.db.billingSubscription.findMany({ where: { contaId }, orderBy: { id: "desc" }, include: COM_ITENS });
    const r = rows.find((x) => statusVigente(x.status)) ?? rows[0];
    return r ? toDetalhe(r) : null;
  }

  async aplicar(contaId: number, snap: AssinaturaStripe, itens: readonly ItemResolvido[], at: Date): Promise<boolean> {
    const existente = await this.db.billingSubscription.findUnique({ where: { stripeSubscriptionId: snap.id }, select: { id: true, contaId: true, stripeUpdatedAt: true } });
    if (existente && existente.contaId !== contaId) throw new Error("assinatura pertence a outra conta");
    if (existente?.stripeUpdatedAt && at.getTime() < existente.stripeUpdatedAt.getTime()) return false;
    const data = {
      status: snap.status, collectionMethod: snap.collectionMethod, currentPeriodStart: snap.currentPeriodStart, currentPeriodEnd: snap.currentPeriodEnd,
      trialEnd: snap.trialEnd, cancelAtPeriodEnd: snap.cancelAtPeriodEnd, canceledAt: snap.canceledAt, livemode: snap.livemode, stripeUpdatedAt: at,
    };
    const sub = existente
      ? await this.db.billingSubscription.update({ where: { id: existente.id }, data })
      : await this.db.billingSubscription.create({ data: { ...data, contaId, stripeSubscriptionId: snap.id } });
    await this.db.billingSubscriptionItem.deleteMany({ where: { subscriptionId: sub.id, moduleId: { notIn: itens.map((i) => i.moduloId) } } });
    for (const i of itens) {
      const campos = { priceId: i.precoId, stripeSubscriptionItemId: i.stripeItemId, stripePriceId: i.stripePriceId, quantity: i.quantity };
      await this.db.billingSubscriptionItem.upsert({
        where: { subscriptionId_moduleId: { subscriptionId: sub.id, moduleId: i.moduloId } },
        update: campos,
        create: { subscriptionId: sub.id, moduleId: i.moduloId, ...campos },
      });
    }
    return true;
  }

  async definirRemocoesPendentes(assinaturaId: number, moduloIds: readonly number[], at: Date | null): Promise<void> {
    await this.db.billingSubscriptionItem.updateMany({ where: { subscriptionId: assinaturaId }, data: { pendingRemovalAt: null } });
    if (at && moduloIds.length > 0) {
      await this.db.billingSubscriptionItem.updateMany({ where: { subscriptionId: assinaturaId, moduleId: { in: [...moduloIds] } }, data: { pendingRemovalAt: at } });
    }
  }

  async porStripeId(stripeSubscriptionId: string): Promise<AssinaturaDetalhe | null> {
    const r = await this.db.billingSubscription.findUnique({ where: { stripeSubscriptionId }, include: COM_ITENS });
    return r ? toDetalhe(r) : null;
  }

  async idPorStripeId(stripeSubscriptionId: string): Promise<number | null> {
    const r = await this.db.billingSubscription.findUnique({ where: { stripeSubscriptionId }, select: { id: true } });
    return r?.id ?? null;
  }
}
