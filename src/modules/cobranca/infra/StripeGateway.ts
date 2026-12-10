/**
 * Adapter do Stripe (porta PaymentGateway). ÚNICO arquivo de produção que importa o SDK `stripe` (architecture.test.ts e eslint.config.js garantem).
 * Mapeia os objetos do SDK para os modelos neutros de domain/stripeModelos.ts (só os campos necessários: sem e-mail/nome de cliente nos eventos)
 * e traduz falhas em GatewayError com um código seguro. O cartão nunca passa pelo backend (Checkout/Portal hospedados no Stripe).
 * A versão da API é FIXA (STRIPE_API_VERSION): subir o SDK não muda o contrato silenciosamente.
 */
import Stripe from "stripe";
import type {
  AlterarItensInput, AssinaturaPorFaturaInput, CheckoutInput, ClienteInput, PaymentGateway, PreviewStripe,
} from "../application/ports.ts";
import { GatewayError, WebhookAssinaturaInvalidaError } from "../domain/errors.ts";
import {
  type AssinaturaStripe, type CollectionMethod, type EventoStripe, type FaturaStripe, type StatusAssinatura, type StatusFatura,
} from "../domain/stripeModelos.ts";

export const STRIPE_API_VERSION: Stripe.LatestApiVersion = "2026-11-18.endive";

export interface StripeGatewayConfig {
  readonly secretKey: string;
  readonly webhookSecret: string;
  readonly livemode: boolean;
}

const dateOf = (s: number | null | undefined): Date | null => (typeof s === "number" ? new Date(s * 1000) : null);
const idOf = (v: string | { id: string } | null | undefined): string | null => (typeof v === "string" ? v : (v?.id ?? null));

function empresaIdDe(metadata: Stripe.Metadata | null | undefined): number | null {
  const raw = metadata?.empresa_id;
  return raw && /^\d{1,9}$/.test(raw) ? Number(raw) : null;
}

function toAssinatura(s: Stripe.Subscription): AssinaturaStripe {
  const itens = s.items.data;
  const fins = itens.map((i) => i.current_period_end).filter((n): n is number => typeof n === "number");
  const inicios = itens.map((i) => i.current_period_start).filter((n): n is number => typeof n === "number");
  return {
    id: s.id,
    customerId: idOf(s.customer) as string,
    status: s.status as StatusAssinatura,
    collectionMethod: s.collection_method as CollectionMethod,
    currentPeriodStart: dateOf(inicios.length ? Math.max(...inicios) : null),
    currentPeriodEnd: dateOf(fins.length ? Math.min(...fins) : null),
    trialEnd: dateOf(s.trial_end),
    cancelAtPeriodEnd: s.cancel_at_period_end,
    canceledAt: dateOf(s.canceled_at),
    livemode: s.livemode,
    empresaIdMeta: empresaIdDe(s.metadata),
    itens: itens.map((i) => ({ id: i.id, priceId: i.price.id, quantity: i.quantity ?? 1 })),
  };
}

function toFatura(i: Stripe.Invoice): FaturaStripe {
  const sub = i.parent?.subscription_details ?? null;
  const status = (i.status ?? "draft") as StatusFatura;
  return {
    id: i.id as string,
    customerId: idOf(i.customer) as string,
    subscriptionId: idOf(sub?.subscription),
    status,
    amountDueCents: i.amount_due,
    amountPaidCents: i.amount_paid,
    currency: i.currency,
    dueDate: dateOf(i.due_date) ?? dateOf(i.status_transitions?.finalized_at),
    paidAt: dateOf(i.status_transitions?.paid_at),
    periodStart: dateOf(i.period_start),
    periodEnd: dateOf(i.period_end),
    hostedInvoiceUrl: i.hosted_invoice_url ?? null,
    livemode: i.livemode,
    empresaIdMeta: empresaIdDe(sub?.metadata),
  };
}

function toEvento(e: Stripe.Event): EventoStripe {
  const base = { id: e.id, type: e.type, created: new Date(e.created * 1000), livemode: e.livemode };
  if (e.type.startsWith("customer.subscription.")) return { ...base, kind: "assinatura", objeto: toAssinatura(e.data.object as Stripe.Subscription) };
  if (e.type.startsWith("invoice.")) return { ...base, kind: "fatura", objeto: toFatura(e.data.object as Stripe.Invoice) };
  if (e.type.startsWith("checkout.session.")) {
    const s = e.data.object as Stripe.Checkout.Session;
    return {
      ...base, kind: "checkout",
      objeto: { id: s.id, customerId: idOf(s.customer), subscriptionId: idOf(s.subscription), livemode: s.livemode, empresaIdMeta: empresaIdDe(s.metadata) },
    };
  }
  return { ...base, kind: "outro", objeto: null };
}

const codigoSeguro = (raw: unknown, fallback: string): string => (typeof raw === "string" && /^[a-z0-9_]{1,64}$/.test(raw) ? raw : fallback);

/** SDK -> GatewayError (código seguro; a mensagem do Stripe nunca sai daqui). */
export function toGatewayError(e: unknown): GatewayError {
  if (e instanceof GatewayError) return e;
  const err = (e ?? {}) as { code?: unknown; type?: unknown; statusCode?: unknown };
  const transitorio = err.type === "StripeConnectionError" || err.type === "StripeRateLimitError" || err.type === "StripeAPIError" || (typeof err.statusCode === "number" && err.statusCode >= 500);
  const tipo = typeof err.type === "string" ? err.type.replace(/^Stripe/, "").replace(/Error$/, "").replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase() : "unknown";
  return new GatewayError(codigoSeguro(err.code, codigoSeguro(tipo, "unknown")), transitorio);
}

const isMissing = (e: unknown) => (e as { code?: unknown } | null)?.code === "resource_missing";

export class StripeGateway implements PaymentGateway {
  readonly livemode: boolean;
  private readonly stripe: Stripe;

  constructor(private readonly config: StripeGatewayConfig, stripe?: Stripe) {
    this.livemode = config.livemode;
    this.stripe = stripe ?? new Stripe(config.secretKey, { apiVersion: STRIPE_API_VERSION, maxNetworkRetries: 2, timeout: 15_000, appInfo: { name: "sga-back" } });
  }

  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      throw toGatewayError(e);
    }
  }

  verificarEvento(corpoBruto: string, assinatura: string | undefined): EventoStripe {
    if (!assinatura) throw new WebhookAssinaturaInvalidaError();
    try {
      return toEvento(this.stripe.webhooks.constructEvent(corpoBruto, assinatura, this.config.webhookSecret));
    } catch {
      throw new WebhookAssinaturaInvalidaError();
    }
  }

  criarProduto(i: { codigo: string; nome: string; descricao: string | null; chaveIdempotencia: string }): Promise<string> {
    return this.call(async () => (await this.stripe.products.create(
      { name: i.nome, ...(i.descricao ? { description: i.descricao } : {}), metadata: { modulo_code: i.codigo } },
      { idempotencyKey: i.chaveIdempotencia },
    )).id);
  }

  criarPreco(i: { productId: string; amountCents: number; chaveIdempotencia: string }): Promise<string> {
    return this.call(async () => (await this.stripe.prices.create(
      { product: i.productId, unit_amount: i.amountCents, currency: "brl", recurring: { interval: "month" } },
      { idempotencyKey: i.chaveIdempotencia },
    )).id);
  }

  criarCliente(i: ClienteInput): Promise<string> {
    return this.call(async () => (await this.stripe.customers.create(
      { name: i.nome, metadata: { empresa_id: String(i.empresaId) } },
      { idempotencyKey: i.chaveIdempotencia },
    )).id);
  }

  definirEmailCliente(customerId: string, email: string): Promise<void> {
    return this.call(async () => void (await this.stripe.customers.update(customerId, { email })));
  }

  criarCheckout(i: CheckoutInput): Promise<{ url: string }> {
    return this.call(async () => {
      const meta = { empresa_id: String(i.empresaId) };
      const session = await this.stripe.checkout.sessions.create({
        mode: "subscription",
        customer: i.customerId,
        client_reference_id: String(i.empresaId),
        line_items: i.priceIds.map((price) => ({ price, quantity: 1 })),
        locale: "pt-BR",
        success_url: i.successUrl,
        cancel_url: i.cancelUrl,
        metadata: meta,
        subscription_data: { metadata: meta, ...(i.trialEnd ? { trial_end: Math.floor(i.trialEnd.getTime() / 1000) } : {}) },
      });
      if (!session.url) throw new GatewayError("checkout_sem_url");
      return { url: session.url };
    });
  }

  criarAssinaturaPorFatura(i: AssinaturaPorFaturaInput): Promise<{ assinatura: AssinaturaStripe; urlFatura: string | null }> {
    return this.call(async () => {
      const sub = await this.stripe.subscriptions.create({
        customer: i.customerId,
        items: i.priceIds.map((price) => ({ price, quantity: 1 })),
        collection_method: "send_invoice",
        days_until_due: i.diasParaVencer,
        metadata: { empresa_id: String(i.empresaId) },
        ...(i.trialEnd ? { trial_end: Math.floor(i.trialEnd.getTime() / 1000) } : {}),
        expand: ["latest_invoice"],
      }, { idempotencyKey: i.chaveIdempotencia });
      const fatura = typeof sub.latest_invoice === "object" ? sub.latest_invoice : null;
      return { assinatura: toAssinatura(sub), urlFatura: fatura?.hosted_invoice_url ?? null };
    });
  }

  criarPortal(i: { customerId: string; returnUrl: string }): Promise<{ url: string }> {
    return this.call(async () => ({ url: (await this.stripe.billingPortal.sessions.create({ customer: i.customerId, return_url: i.returnUrl, locale: "pt-BR" })).url }));
  }

  obterAssinatura(id: string): Promise<AssinaturaStripe | null> {
    return this.call(async () => {
      try {
        return toAssinatura(await this.stripe.subscriptions.retrieve(id));
      } catch (e) {
        if (isMissing(e)) return null;
        throw e;
      }
    });
  }

  listarAssinaturas(customerId: string): Promise<AssinaturaStripe[]> {
    return this.call(async () => (await this.stripe.subscriptions.list({ customer: customerId, status: "all", limit: 10 })).data.map(toAssinatura));
  }

  obterFatura(id: string): Promise<FaturaStripe | null> {
    return this.call(async () => {
      try {
        return toFatura(await this.stripe.invoices.retrieve(id));
      } catch (e) {
        if (isMissing(e)) return null;
        throw e;
      }
    });
  }

  listarFaturas(customerId: string, limite: number): Promise<FaturaStripe[]> {
    return this.call(async () => (await this.stripe.invoices.list({ customer: customerId, limit: limite })).data.map(toFatura));
  }

  /**
   * Adições valem agora (pró-rata e cobrança imediata calculados PELO STRIPE); remoções só na próxima renovação, por um Subscription Schedule
   * (fase atual até o fim do período + fase seguinte sem o módulo; ao terminar, o schedule é liberado e a assinatura segue sozinha).
   */
  alterarItens(i: AlterarItensInput): Promise<AssinaturaStripe> {
    return this.call(async () => {
      let sub = await this.stripe.subscriptions.retrieve(i.subscriptionId);
      const scheduleId = idOf(sub.schedule);
      if (scheduleId) {
        await this.stripe.subscriptionSchedules.release(scheduleId);
        sub = await this.stripe.subscriptions.retrieve(i.subscriptionId);
      }
      if (i.adicionar.length > 0) {
        sub = await this.stripe.subscriptions.update(i.subscriptionId, {
          items: i.adicionar.map((price) => ({ price, quantity: 1 })),
          proration_behavior: "always_invoice",
          payment_behavior: "error_if_incomplete",
        }, { idempotencyKey: `${i.chaveIdempotencia}:upd` });
      }
      const agora = new Set(sub.items.data.map((it) => it.price.id));
      const fim = new Set(i.noFimDoPeriodo);
      const igual = agora.size === fim.size && [...agora].every((p) => fim.has(p));
      if (!igual) {
        const schedule = await this.stripe.subscriptionSchedules.create({ from_subscription: i.subscriptionId }, { idempotencyKey: `${i.chaveIdempotencia}:sch` });
        const atual = schedule.phases[0];
        await this.stripe.subscriptionSchedules.update(schedule.id, {
          end_behavior: "release",
          proration_behavior: "none",
          phases: [
            { items: atual.items.map((it) => ({ price: idOf(it.price) as string, quantity: it.quantity ?? 1 })), start_date: atual.start_date, end_date: atual.end_date },
            { items: [...fim].map((price) => ({ price, quantity: 1 })), duration: { interval: "month", interval_count: 1 } },
          ],
        });
        sub = await this.stripe.subscriptions.retrieve(i.subscriptionId);
      }
      return toAssinatura(sub);
    });
  }

  preverAlteracao(i: { customerId: string; subscriptionId: string; adicionar: readonly string[] }): Promise<PreviewStripe> {
    return this.call(async () => {
      const fatura = await this.stripe.invoices.createPreview({
        customer: i.customerId,
        subscription: i.subscriptionId,
        subscription_details: { items: i.adicionar.map((price) => ({ price, quantity: 1 })), proration_behavior: "always_invoice" },
      });
      return {
        currency: fatura.currency,
        totalCents: fatura.total,
        amountDueCents: fatura.amount_due,
        dataCobranca: dateOf(fatura.next_payment_attempt),
        linhas: fatura.lines.data.map((l) => ({ descricao: l.description, amountCents: l.amount, proration: l.parent?.subscription_item_details?.proration ?? false })),
      };
    });
  }
}
