/**
 * Modelos NEUTROS do que vem do Stripe (o SDK fica só em infra/StripeGateway.ts, que mapeia para estes tipos). Puro.
 * Dinheiro em centavos inteiros, exatamente como o Stripe devolveu; datas em Date. Só os campos necessários (sem e-mail/nome de cliente).
 */

export type StatusAssinatura = "incomplete" | "incomplete_expired" | "trialing" | "active" | "past_due" | "canceled" | "unpaid" | "paused";
export type StatusFatura = "draft" | "open" | "paid" | "uncollectible" | "void";
export type MetodoPagamento = "cartao" | "boleto_pix";
export type CollectionMethod = "charge_automatically" | "send_invoice";

/** Prazo (dias) para pagar a fatura mensal por boleto/Pix (collection_method = send_invoice). */
export const DIAS_PARA_VENCER_FATURA = 7;

export interface ItemAssinaturaStripe {
  readonly id: string;
  readonly priceId: string;
  readonly quantity: number;
}

export interface AssinaturaStripe {
  readonly id: string;
  readonly customerId: string;
  readonly status: StatusAssinatura;
  readonly collectionMethod: CollectionMethod;
  readonly currentPeriodStart: Date | null;
  readonly currentPeriodEnd: Date | null;
  readonly trialEnd: Date | null;
  readonly cancelAtPeriodEnd: boolean;
  readonly canceledAt: Date | null;
  readonly livemode: boolean;
  /** metadata.empresa_id da assinatura (cross-check do tenant); null se ausente. */
  readonly empresaIdMeta: number | null;
  readonly itens: readonly ItemAssinaturaStripe[];
}

export interface FaturaStripe {
  readonly id: string;
  readonly customerId: string;
  readonly subscriptionId: string | null;
  readonly status: StatusFatura;
  readonly amountDueCents: number;
  readonly amountPaidCents: number;
  readonly currency: string;
  /** Boleto/Pix: due_date do Stripe. Cartão: o Stripe não tem vencimento, vale o momento da finalização (quando a cobrança passa a ser devida). */
  readonly dueDate: Date | null;
  readonly paidAt: Date | null;
  readonly periodStart: Date | null;
  readonly periodEnd: Date | null;
  readonly hostedInvoiceUrl: string | null;
  readonly livemode: boolean;
  readonly empresaIdMeta: number | null;
}

export interface CheckoutStripe {
  readonly id: string;
  readonly customerId: string | null;
  readonly subscriptionId: string | null;
  readonly livemode: boolean;
  readonly empresaIdMeta: number | null;
}

/** Evento do webhook já verificado e MINIMIZADO: é isto (e só isto) que se grava em billing_stripe_events.payload. */
export type EventoStripe = {
  readonly id: string;
  readonly type: string;
  readonly created: Date;
  readonly livemode: boolean;
} & (
  | { readonly kind: "assinatura"; readonly objeto: AssinaturaStripe }
  | { readonly kind: "fatura"; readonly objeto: FaturaStripe }
  | { readonly kind: "checkout"; readonly objeto: CheckoutStripe }
  | { readonly kind: "outro"; readonly objeto: null }
);

/** Cliente do objeto do evento (para achar a empresa). */
export function clienteDoEvento(e: EventoStripe): string | null {
  return e.objeto?.customerId ?? null;
}

export function empresaMetaDoEvento(e: EventoStripe): number | null {
  return e.objeto?.empresaIdMeta ?? null;
}

const DATAS_ASSINATURA = ["currentPeriodStart", "currentPeriodEnd", "trialEnd", "canceledAt"] as const;
const DATAS_FATURA = ["dueDate", "paidAt", "periodStart", "periodEnd"] as const;

type Json = Record<string, unknown>;

const reviveDatas = (obj: Json, campos: readonly string[]): Json => {
  const out = { ...obj };
  for (const campo of campos) out[campo] = typeof out[campo] === "string" ? new Date(out[campo] as string) : null;
  return out;
};

/** JSON do evento (datas ISO) para a coluna payload. */
export const eventoParaJson = (e: EventoStripe): Json => JSON.parse(JSON.stringify(e)) as Json;

/** Inverso de eventoParaJson (reprocessamento de eventos FAILED). Payload inválido => null. */
export function eventoDeJson(raw: unknown): EventoStripe | null {
  if (typeof raw !== "object" || raw === null) return null;
  const j = raw as Json;
  if (typeof j.id !== "string" || typeof j.type !== "string" || typeof j.created !== "string" || typeof j.livemode !== "boolean") return null;
  const base = { id: j.id, type: j.type, created: new Date(j.created), livemode: j.livemode };
  const objeto = j.objeto as Json | null;
  switch (j.kind) {
    case "assinatura": return objeto ? ({ ...base, kind: "assinatura", objeto: reviveDatas(objeto, DATAS_ASSINATURA) } as unknown as EventoStripe) : null;
    case "fatura": return objeto ? ({ ...base, kind: "fatura", objeto: reviveDatas(objeto, DATAS_FATURA) } as unknown as EventoStripe) : null;
    case "checkout": return objeto ? ({ ...base, kind: "checkout", objeto } as unknown as EventoStripe) : null;
    case "outro": return { ...base, kind: "outro", objeto: null };
    default: return null;
  }
}
