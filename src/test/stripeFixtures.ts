/** Fábricas de modelos neutros do Stripe e de cenários da cobrança para os testes (sem SDK e sem rede). Só testes importam. */
import type { FakeStore } from "./cobrancaFakes.ts";
import { NOW } from "./cobrancaFakes.ts";
import { eventoParaJson, type AssinaturaStripe, type EventoStripe, type FaturaStripe } from "../modules/cobranca/domain/stripeModelos.ts";

export const assinaturaStripe = (o: Partial<AssinaturaStripe> = {}): AssinaturaStripe => ({
  id: "sub_1", customerId: "cus_1", status: "active", collectionMethod: "charge_automatically", currentPeriodStart: new Date("2026-12-01T00:00:00Z"),
  currentPeriodEnd: new Date("2027-01-01T00:00:00Z"), trialEnd: null, cancelAtPeriodEnd: false, canceledAt: null, livemode: false, empresaIdMeta: 1,
  itens: [{ id: "si_1", priceId: "price_chamada", quantity: 1 }], ...o,
});

export const faturaStripe = (o: Partial<FaturaStripe> = {}): FaturaStripe => ({
  id: "in_1", customerId: "cus_1", subscriptionId: "sub_1", status: "open", amountDueCents: 9900, amountPaidCents: 0, currency: "brl", dueDate: new Date("2026-12-20T00:00:00Z"),
  paidAt: null, periodStart: new Date("2026-12-01T00:00:00Z"), periodEnd: new Date("2027-01-01T00:00:00Z"), hostedInvoiceUrl: "https://invoice.stripe.test/i/in_1", livemode: false,
  empresaIdMeta: null, ...o,
});

interface EventoOpts {
  readonly id?: string;
  readonly created?: Date;
  readonly livemode?: boolean;
}

const base = (type: string, o: EventoOpts) => ({ id: o.id ?? `evt_${type}_${Math.random().toString(36).slice(2, 8)}`, type, created: o.created ?? NOW, livemode: o.livemode ?? false });

export const eventoDeAssinatura = (type: string, objeto: AssinaturaStripe, o: EventoOpts = {}): EventoStripe => ({ ...base(type, o), kind: "assinatura", objeto });
export const eventoDeFatura = (type: string, objeto: FaturaStripe, o: EventoOpts = {}): EventoStripe => ({ ...base(type, o), kind: "fatura", objeto });
export const eventoDeCheckout = (objeto: { customerId?: string | null; subscriptionId?: string | null; empresaIdMeta?: number | null } = {}, o: EventoOpts = {}): EventoStripe => ({
  ...base("checkout.session.completed", o), kind: "checkout",
  objeto: { id: "cs_1", customerId: objeto.customerId === undefined ? "cus_1" : objeto.customerId, subscriptionId: objeto.subscriptionId === undefined ? "sub_1" : objeto.subscriptionId, livemode: false, empresaIdMeta: objeto.empresaIdMeta ?? null },
});
export const eventoOutro = (type: string, o: EventoOpts = {}): EventoStripe => ({ ...base(type, o), kind: "outro", objeto: null });

/** Corpo "bruto" do FakePaymentGateway (JSON do evento minimizado; a assinatura aceita é "valid"). */
export const corpoDoEvento = (e: EventoStripe) => JSON.stringify(eventoParaJson(e));

/** Módulo + versão de preço corrente já sincronizados no Stripe (o que o Checkout exige). */
export function semearModulo(store: FakeStore, code: string, amountCents: number, o: { stripePriceId?: string | null; stripeProductId?: string | null; permissionModules?: string[]; ativo?: boolean } = {}) {
  const id = store.nextId();
  store.modulos.push({
    id, code, nome: code[0].toUpperCase() + code.slice(1), descricao: null, permissionModules: o.permissionModules ?? [], ativo: o.ativo ?? true, ordem: id,
    stripeProductId: o.stripeProductId === undefined ? `prod_${code}` : o.stripeProductId, stripeSyncError: null, createdAt: NOW, updatedAt: NOW,
  });
  const precoId = store.nextId();
  store.precos.push({
    id: precoId, moduloId: id, amountCents, currency: "brl", interval: "month", isCurrent: true, motivo: "seed", createdBy: null,
    stripePriceId: o.stripePriceId === undefined ? `price_${code}` : o.stripePriceId, stripeSyncError: null, createdAt: NOW,
  });
  return { moduloId: id, precoId };
}
