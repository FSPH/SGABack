/**
 * Payloads de webhook no formato REAL do Stripe (objeto `event` da API) e assinatura local com o SDK (`generateTestHeaderString`): nada vai à rede.
 * Só testes importam (o SDK é proibido fora do StripeGateway em código de produção; ver architecture.test.ts).
 */
import Stripe from "stripe";

export const WEBHOOK_SECRET = "whsec_testsecret0123456789";
export const SECRET_KEY = "sk_test_0123456789abcdef";

const T0 = 1_796_800_000; // 2026-12-09

export interface PayloadOpts {
  eventId?: string;
  created?: number;
  livemode?: boolean;
}

export function subscriptionObject(o: { id?: string; customer?: string; status?: string; empresaId?: number | null; prices?: string[]; collectionMethod?: string; livemode?: boolean } = {}) {
  return {
    id: o.id ?? "sub_1", object: "subscription", customer: o.customer ?? "cus_1", status: o.status ?? "active", collection_method: o.collectionMethod ?? "charge_automatically",
    cancel_at_period_end: false, canceled_at: null, trial_end: null, livemode: o.livemode ?? false,
    metadata: o.empresaId === null ? {} : { empresa_id: String(o.empresaId ?? 1) },
    items: {
      object: "list",
      data: (o.prices ?? ["price_chamada"]).map((p, i) => ({ id: `si_${i + 1}`, object: "subscription_item", quantity: 1, current_period_start: T0, current_period_end: T0 + 2_592_000, price: { id: p, object: "price" } })),
    },
  };
}

export function invoiceObject(o: { id?: string; customer?: string; subscription?: string | null; status?: string; amountDue?: number; amountPaid?: number; dueDate?: number | null; empresaId?: number | null; currency?: string } = {}) {
  return {
    id: o.id ?? "in_1", object: "invoice", customer: o.customer ?? "cus_1", status: o.status ?? "open", amount_due: o.amountDue ?? 9900, amount_paid: o.amountPaid ?? 0,
    currency: o.currency ?? "brl", due_date: o.dueDate === undefined ? null : o.dueDate, period_start: T0, period_end: T0 + 2_592_000, hosted_invoice_url: "https://invoice.stripe.test/i/in_1",
    livemode: false, status_transitions: { finalized_at: T0, paid_at: o.status === "paid" ? T0 + 60 : null },
    parent: o.subscription === null ? null : { type: "subscription_details", subscription_details: { subscription: o.subscription ?? "sub_1", metadata: o.empresaId === null || o.empresaId === undefined ? {} : { empresa_id: String(o.empresaId) } } },
    customer_email: "pessoa@exemplo.com", customer_name: "Pessoa Física",
  };
}

export function checkoutObject(o: { customer?: string | null; subscription?: string | null; empresaId?: number | null } = {}) {
  return {
    id: "cs_test_1", object: "checkout.session", customer: o.customer === undefined ? "cus_1" : o.customer, subscription: o.subscription === undefined ? "sub_1" : o.subscription, livemode: false,
    metadata: o.empresaId === null ? {} : { empresa_id: String(o.empresaId ?? 1) }, customer_details: { email: "pessoa@exemplo.com", name: "Pessoa Física" },
  };
}

export function eventBody(type: string, object: unknown, o: PayloadOpts = {}): string {
  return JSON.stringify({
    id: o.eventId ?? `evt_${type.replace(/\W/g, "_")}`, object: "event", api_version: "2026-11-18.endive", created: o.created ?? T0, livemode: o.livemode ?? false, type,
    data: { object }, pending_webhooks: 1, request: { id: null, idempotency_key: null },
  });
}

/** Cabeçalho `Stripe-Signature` válido para o corpo (HMAC com o segredo, carimbo de tempo = agora). */
export function sign(body: string, secret = WEBHOOK_SECRET, timestamp?: number): string {
  return Stripe.webhooks.generateTestHeaderString({ payload: body, secret, ...(timestamp ? { timestamp } : {}) });
}

export const T_EVENTO = T0;
