import type Stripe from "stripe";
import { describe, expect, it, vi } from "vitest";
import { GatewayError, WebhookAssinaturaInvalidaError } from "../domain/errors.ts";
import { checkoutObject, eventBody, invoiceObject, SECRET_KEY, sign, subscriptionObject, WEBHOOK_SECRET } from "../../../test/stripePayloads.ts";
import { STRIPE_API_VERSION, StripeGateway, toGatewayError } from "./StripeGateway.ts";

const config = { secretKey: SECRET_KEY, webhookSecret: WEBHOOK_SECRET, livemode: false };
const real = () => new StripeGateway(config);

describe("StripeGateway: versão da API e construção", () => {
  it("a apiVersion é fixa (constante do adapter), não a do dashboard", () => {
    expect(STRIPE_API_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}\.[a-z]+$/);
  });
});

describe("StripeGateway.verificarEvento (HMAC antes de qualquer I/O)", () => {
  const body = eventBody("customer.subscription.updated", subscriptionObject());

  it("assinatura válida devolve o evento minimizado (sem e-mail/nome de cliente)", () => {
    const e = real().verificarEvento(eventBody("invoice.paid", invoiceObject({ status: "paid", amountPaid: 9900 })), sign(eventBody("invoice.paid", invoiceObject({ status: "paid", amountPaid: 9900 }))));
    expect(e).toMatchObject({ type: "invoice.paid", kind: "fatura", livemode: false, objeto: { id: "in_1", customerId: "cus_1", subscriptionId: "sub_1", status: "paid", amountPaidCents: 9900, currency: "brl" } });
    const json = JSON.stringify(e);
    expect(json).not.toContain("pessoa@exemplo.com");
    expect(json).not.toContain("Pessoa Física");
  });

  it("ausente, adulterada, segredo errado ou carimbo fora da tolerância => WebhookAssinaturaInvalidaError", () => {
    const gw = real();
    expect(() => gw.verificarEvento(body, undefined)).toThrow(WebhookAssinaturaInvalidaError);
    expect(() => gw.verificarEvento(body, "lixo")).toThrow(WebhookAssinaturaInvalidaError);
    expect(() => gw.verificarEvento(`${body} `, sign(body))).toThrow(WebhookAssinaturaInvalidaError);
    expect(() => gw.verificarEvento(body, sign(body, "whsec_outrosegredo123456"))).toThrow(WebhookAssinaturaInvalidaError);
    expect(() => gw.verificarEvento(body, sign(body, WEBHOOK_SECRET, Math.floor(Date.now() / 1000) - 3600))).toThrow(WebhookAssinaturaInvalidaError);
  });

  it("mapeia assinatura (fim do período = menor dos itens), checkout e tipos desconhecidos", () => {
    const gw = real();
    const sub = eventBody("customer.subscription.created", subscriptionObject({ prices: ["price_a", "price_b"], empresaId: 7, status: "trialing" }));
    expect(gw.verificarEvento(sub, sign(sub))).toMatchObject({
      kind: "assinatura",
      objeto: { id: "sub_1", customerId: "cus_1", status: "trialing", collectionMethod: "charge_automatically", empresaIdMeta: 7, itens: [{ priceId: "price_a" }, { priceId: "price_b" }], currentPeriodEnd: new Date((1_796_800_000 + 2_592_000) * 1000) },
    });
    const chk = eventBody("checkout.session.completed", checkoutObject({ empresaId: 7 }));
    expect(gw.verificarEvento(chk, sign(chk))).toMatchObject({ kind: "checkout", objeto: { customerId: "cus_1", subscriptionId: "sub_1", empresaIdMeta: 7 } });
    const outro = eventBody("charge.refunded", { id: "ch_1", object: "charge" });
    expect(gw.verificarEvento(outro, sign(outro))).toMatchObject({ kind: "outro", objeto: null });
  });

  it("metadata.empresa_id inválido vira null; fatura de cartão usa a finalização como vencimento; boleto usa due_date", () => {
    const gw = real();
    const sub = eventBody("customer.subscription.updated", { ...subscriptionObject(), metadata: { empresa_id: "abc" } });
    expect(gw.verificarEvento(sub, sign(sub))).toMatchObject({ objeto: { empresaIdMeta: null } });
    const cartao = eventBody("invoice.finalized", invoiceObject({ dueDate: null }));
    expect(gw.verificarEvento(cartao, sign(cartao))).toMatchObject({ objeto: { dueDate: new Date(1_796_800_000 * 1000) } });
    const boleto = eventBody("invoice.finalized", invoiceObject({ dueDate: 1_797_000_000, empresaId: 3, subscription: null }));
    expect(gw.verificarEvento(boleto, sign(boleto))).toMatchObject({ objeto: { dueDate: new Date(1_797_000_000 * 1000), subscriptionId: null } });
  });
});

describe("toGatewayError", () => {
  it("usa só um código seguro (nunca a mensagem) e marca falhas transitórias", () => {
    const e = toGatewayError(Object.assign(new Error("Customer cus_1 e-mail a@b.com"), { type: "StripeCardError", code: "card_declined" }));
    expect(e).toBeInstanceOf(GatewayError);
    expect(e.code).toBe("card_declined");
    expect(e.message).not.toContain("a@b.com");
    expect(e.transitorio).toBe(false);
    expect(toGatewayError({ type: "StripeConnectionError" })).toMatchObject({ code: "connection", transitorio: true });
    expect(toGatewayError({ type: "StripeRateLimitError", code: "rate_limit" })).toMatchObject({ code: "rate_limit", transitorio: true });
    expect(toGatewayError({ statusCode: 503 })).toMatchObject({ transitorio: true });
    expect(toGatewayError(new Error("x"))).toMatchObject({ code: "unknown", transitorio: false });
    const g = new GatewayError("x");
    expect(toGatewayError(g)).toBe(g);
    expect(toGatewayError({ code: "Codigo Com Espaço" }).code).toBe("unknown");
  });
});

/** SDK simulado: registra argumentos e devolve objetos no formato do Stripe. */
function sdk() {
  const m = {
    products: { create: vi.fn(async (..._a: unknown[]) => ({ id: "prod_1" })) },
    prices: { create: vi.fn(async (..._a: unknown[]) => ({ id: "price_1" })) },
    customers: { create: vi.fn(async (..._a: unknown[]) => ({ id: "cus_1" })), update: vi.fn(async (..._a: unknown[]) => ({})) },
    checkout: { sessions: { create: vi.fn(async (..._a: unknown[]) => ({ url: "https://checkout.stripe.test/s" })) } },
    billingPortal: { sessions: { create: vi.fn(async (..._a: unknown[]) => ({ url: "https://billing.stripe.test/p" })) } },
    subscriptions: {
      create: vi.fn(async (..._a: unknown[]) => ({ ...subscriptionObject({ collectionMethod: "send_invoice" }), latest_invoice: { id: "in_1", hosted_invoice_url: "https://invoice.stripe.test/i" }, schedule: null })),
      retrieve: vi.fn(async (..._a: unknown[]) => ({ ...subscriptionObject(), schedule: null })),
      update: vi.fn(async (..._a: unknown[]) => ({ ...subscriptionObject({ prices: ["price_a", "price_novo"] }), schedule: null })),
      list: vi.fn(async (..._a: unknown[]) => ({ data: [subscriptionObject()] })),
    },
    subscriptionSchedules: {
      release: vi.fn(async (..._a: unknown[]) => ({})),
      create: vi.fn(async (..._a: unknown[]) => ({ id: "sub_sched_1", phases: [{ start_date: 100, end_date: 200, items: [{ price: "price_chamada", quantity: 1 }] }] })),
      update: vi.fn(async (..._a: unknown[]) => ({})),
    },
    invoices: {
      retrieve: vi.fn(async (..._a: unknown[]) => invoiceObject()),
      list: vi.fn(async (..._a: unknown[]) => ({ data: [invoiceObject()] })),
      createPreview: vi.fn(async (..._a: unknown[]) => ({
        currency: "brl", total: 500, amount_due: 500, next_payment_attempt: 1_797_000_000,
        lines: { data: [{ description: "Pró-rata", amount: 500, parent: { subscription_item_details: { proration: true } } }, { description: "Fixo", amount: 0, parent: null }] },
      })),
    },
    webhooks: { constructEvent: vi.fn() },
  };
  return { m, gw: new StripeGateway(config, m as unknown as Stripe) };
}

describe("StripeGateway: chamadas ao SDK (parâmetros e idempotência)", () => {
  it("Product e Price: idempotency key, BRL mensal, centavos inteiros", async () => {
    const { m, gw } = sdk();
    expect(await gw.criarProduto({ codigo: "chamada", nome: "Chamada", descricao: "Fila", chaveIdempotencia: "k1" })).toBe("prod_1");
    expect(m.products.create).toHaveBeenCalledWith({ name: "Chamada", description: "Fila", metadata: { modulo_code: "chamada" } }, { idempotencyKey: "k1" });
    await gw.criarProduto({ codigo: "x1", nome: "X", descricao: null, chaveIdempotencia: "k2" });
    expect(m.products.create.mock.calls[1][0]).not.toHaveProperty("description");
    expect(await gw.criarPreco({ productId: "prod_1", amountCents: 9900, chaveIdempotencia: "k3" })).toBe("price_1");
    expect(m.prices.create).toHaveBeenCalledWith({ product: "prod_1", unit_amount: 9900, currency: "brl", recurring: { interval: "month" } }, { idempotencyKey: "k3" });
  });

  it("Customer com metadata.empresa_id (só o nome da empresa, sem e-mail); e-mail só pela chamada própria", async () => {
    const { m, gw } = sdk();
    expect(await gw.criarCliente({ empresaId: 7, nome: "Hemocentro", chaveIdempotencia: "k" })).toBe("cus_1");
    expect(m.customers.create).toHaveBeenCalledWith({ name: "Hemocentro", metadata: { empresa_id: "7" } }, { idempotencyKey: "k" });
    await gw.definirEmailCliente("cus_1", "fin@empresa.com");
    expect(m.customers.update).toHaveBeenCalledWith("cus_1", { email: "fin@empresa.com" });
  });

  it("Checkout: mode=subscription, um item por módulo (quantity 1), cliente, metadata e trial_end em segundos", async () => {
    const { m, gw } = sdk();
    const trialEnd = new Date("2026-12-30T12:00:00Z");
    expect(await gw.criarCheckout({ customerId: "cus_1", empresaId: 7, priceIds: ["price_a", "price_b"], trialEnd, successUrl: "https://app/ok", cancelUrl: "https://app/no" })).toEqual({ url: "https://checkout.stripe.test/s" });
    const arg = m.checkout.sessions.create.mock.calls[0][0] as any;
    expect(arg).toMatchObject({
      mode: "subscription", customer: "cus_1", client_reference_id: "7", success_url: "https://app/ok", cancel_url: "https://app/no", locale: "pt-BR",
      line_items: [{ price: "price_a", quantity: 1 }, { price: "price_b", quantity: 1 }], metadata: { empresa_id: "7" },
      subscription_data: { metadata: { empresa_id: "7" }, trial_end: Math.floor(trialEnd.getTime() / 1000) },
    });
    await gw.criarCheckout({ customerId: "cus_1", empresaId: 7, priceIds: ["price_a"], trialEnd: null, successUrl: "s", cancelUrl: "c" });
    expect((m.checkout.sessions.create.mock.calls[1][0] as any).subscription_data).toEqual({ metadata: { empresa_id: "7" } });
  });

  it("Checkout sem url => GatewayError (nunca devolve link vazio)", async () => {
    const { m, gw } = sdk();
    m.checkout.sessions.create.mockResolvedValueOnce({ url: null } as never);
    await expect(gw.criarCheckout({ customerId: "c", empresaId: 1, priceIds: ["p"], trialEnd: null, successUrl: "s", cancelUrl: "c" })).rejects.toMatchObject({ code: "checkout_sem_url" });
  });

  it("boleto/Pix: assinatura send_invoice com days_until_due e link da primeira fatura", async () => {
    const { m, gw } = sdk();
    const r = await gw.criarAssinaturaPorFatura({ customerId: "cus_1", empresaId: 7, priceIds: ["price_a"], trialEnd: null, diasParaVencer: 7, chaveIdempotencia: "k" });
    expect(m.subscriptions.create).toHaveBeenCalledWith(
      { customer: "cus_1", items: [{ price: "price_a", quantity: 1 }], collection_method: "send_invoice", days_until_due: 7, metadata: { empresa_id: "7" }, expand: ["latest_invoice"] },
      { idempotencyKey: "k" },
    );
    expect(r.urlFatura).toBe("https://invoice.stripe.test/i");
    expect(r.assinatura.collectionMethod).toBe("send_invoice");
    await gw.criarAssinaturaPorFatura({ customerId: "cus_1", empresaId: 7, priceIds: ["price_a"], trialEnd: new Date("2027-01-10T00:00:00Z"), diasParaVencer: 7, chaveIdempotencia: "k2" });
    expect((m.subscriptions.create.mock.calls[1][0] as any).trial_end).toBe(Math.floor(new Date("2027-01-10T00:00:00Z").getTime() / 1000));
    m.subscriptions.create.mockResolvedValueOnce({ ...subscriptionObject(), latest_invoice: "in_x", schedule: null } as never);
    expect((await gw.criarAssinaturaPorFatura({ customerId: "c", empresaId: 1, priceIds: ["p"], trialEnd: null, diasParaVencer: 7, chaveIdempotencia: "k3" })).urlFatura).toBeNull();
  });

  it("Portal e leituras (obter/listar), com resource_missing => null e demais erros => GatewayError", async () => {
    const { m, gw } = sdk();
    expect(await gw.criarPortal({ customerId: "cus_1", returnUrl: "https://app/assinatura" })).toEqual({ url: "https://billing.stripe.test/p" });
    expect(m.billingPortal.sessions.create).toHaveBeenCalledWith({ customer: "cus_1", return_url: "https://app/assinatura", locale: "pt-BR" });
    expect((await gw.obterAssinatura("sub_1"))?.id).toBe("sub_1");
    expect((await gw.listarAssinaturas("cus_1"))).toHaveLength(1);
    expect(m.subscriptions.list).toHaveBeenCalledWith({ customer: "cus_1", status: "all", limit: 10 });
    expect((await gw.obterFatura("in_1"))?.amountDueCents).toBe(9900);
    expect(await gw.listarFaturas("cus_1", 5)).toHaveLength(1);
    expect(m.invoices.list).toHaveBeenCalledWith({ customer: "cus_1", limit: 5 });
    m.subscriptions.retrieve.mockRejectedValueOnce(Object.assign(new Error("No such"), { code: "resource_missing" }));
    expect(await gw.obterAssinatura("sub_x")).toBeNull();
    m.invoices.retrieve.mockRejectedValueOnce(Object.assign(new Error("No such"), { code: "resource_missing" }));
    expect(await gw.obterFatura("in_x")).toBeNull();
    m.subscriptions.retrieve.mockRejectedValueOnce(Object.assign(new Error("boom"), { type: "StripeAPIError" }));
    await expect(gw.obterAssinatura("sub_1")).rejects.toMatchObject({ name: "GatewayError", code: "api", transitorio: true });
  });

  it("alterarItens: adição vale agora (always_invoice), remoção só no fim do período via schedule (fase atual + fase sem o módulo)", async () => {
    const { m, gw } = sdk();
    const r = await gw.alterarItens({ subscriptionId: "sub_1", adicionar: ["price_novo"], noFimDoPeriodo: ["price_novo"], chaveIdempotencia: "k" });
    expect(m.subscriptions.update).toHaveBeenCalledWith("sub_1", { items: [{ price: "price_novo", quantity: 1 }], proration_behavior: "always_invoice", payment_behavior: "error_if_incomplete" }, { idempotencyKey: "k:upd" });
    expect(m.subscriptionSchedules.create).toHaveBeenCalledWith({ from_subscription: "sub_1" }, { idempotencyKey: "k:sch" });
    const up = m.subscriptionSchedules.update.mock.calls[0] as any[];
    expect(up[0]).toBe("sub_sched_1");
    expect(up[1]).toMatchObject({
      end_behavior: "release", proration_behavior: "none",
      phases: [{ items: [{ price: "price_chamada", quantity: 1 }], start_date: 100, end_date: 200 }, { items: [{ price: "price_novo", quantity: 1 }], duration: { interval: "month", interval_count: 1 } }],
    });
    expect(r.id).toBe("sub_1");
  });

  it("alterarItens: sem diferença entre agora e o fim do período não cria schedule; schedule existente é liberado antes", async () => {
    const { m, gw } = sdk();
    m.subscriptions.retrieve.mockResolvedValue({ ...subscriptionObject(), schedule: "sub_sched_9" } as never);
    await gw.alterarItens({ subscriptionId: "sub_1", adicionar: [], noFimDoPeriodo: ["price_chamada"], chaveIdempotencia: "k" });
    expect(m.subscriptionSchedules.release).toHaveBeenCalledWith("sub_sched_9");
    expect(m.subscriptions.update).not.toHaveBeenCalled();
    expect(m.subscriptionSchedules.create).not.toHaveBeenCalled();
  });

  it("preverAlteracao: o pró-rata é do Stripe (invoice preview), linhas e valores como vieram", async () => {
    const { m, gw } = sdk();
    const p = await gw.preverAlteracao({ customerId: "cus_1", subscriptionId: "sub_1", adicionar: ["price_novo"] });
    expect(m.invoices.createPreview).toHaveBeenCalledWith({
      customer: "cus_1", subscription: "sub_1", subscription_details: { items: [{ price: "price_novo", quantity: 1 }], proration_behavior: "always_invoice" },
    });
    expect(p).toEqual({
      currency: "brl", totalCents: 500, amountDueCents: 500, dataCobranca: new Date(1_797_000_000 * 1000),
      linhas: [{ descricao: "Pró-rata", amountCents: 500, proration: true }, { descricao: "Fixo", amountCents: 0, proration: false }],
    });
  });

  it("falha do SDK vira GatewayError em toda operação", async () => {
    const { m, gw } = sdk();
    m.products.create.mockRejectedValueOnce(Object.assign(new Error("secret detail"), { type: "StripeInvalidRequestError", code: "parameter_invalid_empty" }));
    await expect(gw.criarProduto({ codigo: "a", nome: "A", descricao: null, chaveIdempotencia: "k" })).rejects.toMatchObject({ code: "parameter_invalid_empty", transitorio: false });
  });
});
