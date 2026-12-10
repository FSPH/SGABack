import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { errorHandler } from "../../../../platform/http/errorHandler.ts";
import { createCobrancaHarness, type CobrancaHarness } from "../../../../test/cobrancaFakes.ts";
import { FakePaymentGateway } from "../../../../test/fakePaymentGateway.ts";
import { assinaturaStripe, faturaStripe, semearModulo } from "../../../../test/stripeFixtures.ts";
import { checkoutObject, eventBody, invoiceObject, SECRET_KEY, sign, subscriptionObject, WEBHOOK_SECRET } from "../../../../test/stripePayloads.ts";
import { StripeGateway } from "../../infra/StripeGateway.ts";
import { WEBHOOK_MAX_BYTES } from "./stripeWebhookRoute.ts";

// Verificação REAL (StripeGateway.verificarEvento com HMAC do SDK, sem rede); o resto do Stripe é o fake em memória.
const real = new StripeGateway({ secretKey: SECRET_KEY, webhookSecret: WEBHOOK_SECRET, livemode: false });

let gw: FakePaymentGateway;
let h: CobrancaHarness;
let app: Hono;

function montar(gateway: FakePaymentGateway | null) {
  h = createCobrancaHarness({ gateway });
  const a = new Hono();
  a.route("/api/webhooks/stripe", h.cobranca.routers.webhookStripe);
  a.onError(errorHandler);
  return a;
}

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  gw = new FakePaymentGateway();
  gw.verificador = (corpo, assinatura) => real.verificarEvento(corpo, assinatura);
  app = montar(gw);
  semearModulo(h.store, "chamada", 9900, { permissionModules: ["app.acessar"] });
  await h.cobranca.avaliacao.garantirConta(1);
  h.store.patchConta(1, { stripeCustomerId: "cus_1" });
});

const post = (body: string, headers: Record<string, string> = {}) => app.request("/api/webhooks/stripe", { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
const assinado = (body: string) => post(body, { "stripe-signature": sign(body) });
const json = async (r: Response) => (await r.json()) as any;

describe("POST /api/webhooks/stripe (sem authMiddleware, corpo bruto, HMAC antes de tudo)", () => {
  it("assinatura válida: 200, sem credencial nenhuma, grava a assinatura e processa", async () => {
    gw.assinaturas.set("sub_1", assinaturaStripe());
    const r = await assinado(eventBody("customer.subscription.created", subscriptionObject({ empresaId: 1 }), { eventId: "evt_a" }));
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({ received: true, result: "processado" });
    expect(h.store.subs).toHaveLength(1);
    expect(h.store.eventos.get("evt_a")?.status).toBe("PROCESSED");
  });

  it("o HMAC vale sobre os BYTES EXATOS: corpo com indentação e acentos assinado e entregue idêntico passa; reserializado, não", async () => {
    gw.assinaturas.set("sub_1", assinaturaStripe());
    const pretty = JSON.stringify(JSON.parse(eventBody("customer.subscription.updated", subscriptionObject({ empresaId: 1 }), { eventId: "evt_pretty" })), null, 4).replace("sub_1", "sub_1") + "\n";
    expect((await assinado(pretty)).status).toBe(200);
    const reserializado = JSON.stringify(JSON.parse(pretty));
    expect((await post(reserializado, { "stripe-signature": sign(pretty) })).status).toBe(400);
  });

  it("assinatura inválida, ausente, de outro segredo ou corpo adulterado => 400 e NENHUMA escrita", async () => {
    const body = eventBody("customer.subscription.created", subscriptionObject({ empresaId: 1 }), { eventId: "evt_bad" });
    for (const headers of [{}, { "stripe-signature": "t=1,v1=abc" }, { "stripe-signature": sign(body, "whsec_outrosegredo123456") }]) {
      const r = await post(body, headers);
      expect(r.status).toBe(400);
      expect(await json(r)).toMatchObject({ code: "INVALID_SIGNATURE" });
    }
    expect((await post(`${body} `, { "stripe-signature": sign(body) })).status).toBe(400);
    expect(h.store.eventos.size).toBe(0);
    expect(h.store.subs).toEqual([]);
    expect(h.store.locks).toEqual([]);
    expect(gw.calls.filter((c) => c.op !== "verificarEvento")).toEqual([]);
  });

  it("evento duplicado => 200 'duplicado' sem refazer", async () => {
    gw.assinaturas.set("sub_1", assinaturaStripe());
    const body = eventBody("customer.subscription.updated", subscriptionObject({ empresaId: 1 }), { eventId: "evt_d" });
    expect(await json(await assinado(body))).toMatchObject({ result: "processado" });
    const chamadas = gw.calls.length;
    expect(await json(await assinado(body))).toEqual({ received: true, result: "duplicado" });
    expect(gw.calls.length).toBe(chamadas + 1);
  });

  it("falha ao processar => 500 (o Stripe reentrega), evento FAILED; a reentrega conclui", async () => {
    gw.falhar("obterAssinatura", new Error("banco fora") as never, true);
    const body = eventBody("customer.subscription.updated", subscriptionObject({ empresaId: 1 }), { eventId: "evt_5" });
    gw.assinaturas.set("sub_1", assinaturaStripe());
    const r = await assinado(body);
    expect(r.status).toBe(500);
    expect(await json(r)).toEqual({ error: "Falha ao processar o evento", code: "WEBHOOK_FAILED" });
    expect(h.store.eventos.get("evt_5")?.status).toBe("FAILED");
    expect((await assinado(body)).status).toBe(200);
    expect(h.store.eventos.get("evt_5")).toMatchObject({ status: "PROCESSED", attempts: 2 });
  });

  it("livemode divergente => 200 e IGNORED; cliente desconhecido => 200 e IGNORED", async () => {
    const live = eventBody("customer.subscription.updated", { ...subscriptionObject({ empresaId: 1 }), livemode: true }, { eventId: "evt_live", livemode: true });
    expect(await json(await assinado(live))).toMatchObject({ result: "ignorado" });
    expect(h.store.eventos.get("evt_live")?.status).toBe("IGNORED");
    const estranho = eventBody("invoice.paid", invoiceObject({ customer: "cus_de_outro_sistema" }), { eventId: "evt_estranho" });
    expect(await json(await assinado(estranho))).toMatchObject({ result: "ignorado" });
    expect(h.store.subs).toEqual([]);
    expect(h.store.invoices).toEqual([]);
  });

  it("pagamento (invoice.paid assinado) leva a conta para ATIVA na hora e a fatura fica paga, valores em centavos como vieram", async () => {
    gw.assinaturas.set("sub_1", assinaturaStripe({ status: "past_due" }));
    gw.faturas.set("in_1", faturaStripe({ dueDate: new Date("2026-11-27T12:00:00Z") })); // 12 dias de atraso
    await assinado(eventBody("invoice.payment_failed", invoiceObject({ empresaId: 1 }), { eventId: "evt_pf" }));
    expect(h.store.contas[0].accessState).toBe("RESTRITA");
    gw.assinaturas.set("sub_1", assinaturaStripe());
    gw.faturas.set("in_1", faturaStripe({ status: "paid", amountDueCents: 0, amountPaidCents: 9900, paidAt: new Date("2026-12-09T12:00:00Z") }));
    const r = await assinado(eventBody("invoice.paid", invoiceObject({ status: "paid", amountDue: 0, amountPaid: 9900, empresaId: 1 }), { eventId: "evt_paid" }));
    expect(r.status).toBe(200);
    expect(h.store.contas[0].accessState).toBe("ATIVA");
    expect(h.store.invoices[0].record).toMatchObject({ status: "paid", amountPaidCents: 9900, amountDueCents: 0 });
  });

  it("checkout.session.completed assinado sincroniza a assinatura", async () => {
    gw.assinaturas.set("sub_1", assinaturaStripe());
    expect((await assinado(eventBody("checkout.session.completed", checkoutObject({ empresaId: 1 }), { eventId: "evt_cs" }))).status).toBe(200);
    expect(h.store.subs).toHaveLength(1);
  });

  it("empresa do metadata diferente da do cliente => 500 (FAILED) e nada gravado", async () => {
    const r = await assinado(eventBody("customer.subscription.updated", subscriptionObject({ empresaId: 99 }), { eventId: "evt_div" }));
    expect(r.status).toBe(500);
    expect(h.store.subs).toEqual([]);
    expect(h.store.eventos.get("evt_div")?.status).toBe("FAILED");
  });

  it(`corpo acima de ${WEBHOOK_MAX_BYTES / 1024} KB => 413 antes de qualquer verificação ou escrita`, async () => {
    const r = await post("x".repeat(WEBHOOK_MAX_BYTES + 1), { "stripe-signature": "t=1,v1=abc" });
    expect(r.status).toBe(413);
    expect(h.store.eventos.size).toBe(0);
    expect(gw.calls).toEqual([]);
  });

  it("sem integração (gateway nulo) => 503 e nada gravado", async () => {
    app = montar(null);
    const r = await post("{}", { "stripe-signature": "t=1,v1=abc" });
    expect(r.status).toBe(503);
    expect(await json(r)).toMatchObject({ code: "BILLING_UNAVAILABLE" });
    expect(h.store.eventos.size).toBe(0);
  });

  it("rate limit por IP (generoso: 600/min) responde 429", async () => {
    let ultimo = 0;
    for (let i = 0; i < 601; i++) ultimo = (await post("{}")).status;
    expect(ultimo).toBe(429);
  });
});
