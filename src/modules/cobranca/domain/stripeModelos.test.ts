import { describe, expect, it } from "vitest";
import { assinaturaStripe, eventoDeAssinatura, eventoDeCheckout, eventoDeFatura, eventoOutro, faturaStripe } from "../../../test/stripeFixtures.ts";
import { clienteDoEvento, empresaMetaDoEvento, eventoDeJson, eventoParaJson } from "./stripeModelos.ts";

describe("evento <-> JSON (payload minimizado de billing_stripe_events)", () => {
  it("round-trip preserva datas, valores em centavos e itens", () => {
    for (const e of [
      eventoDeAssinatura("customer.subscription.updated", assinaturaStripe({ trialEnd: new Date("2027-01-10T00:00:00Z"), canceledAt: new Date("2026-12-09T00:00:00Z") })),
      eventoDeFatura("invoice.paid", faturaStripe({ status: "paid", amountPaidCents: 9900, paidAt: new Date("2026-12-09T12:00:00Z"), dueDate: null })),
      eventoDeCheckout({ empresaIdMeta: 3 }),
      eventoOutro("charge.refunded"),
    ]) {
      const json = JSON.parse(JSON.stringify(eventoParaJson(e)));
      expect(eventoDeJson(json)).toEqual(e);
    }
  });

  it("o payload só tem campos necessários: nada de e-mail, nome ou endereço de cliente", () => {
    const json = JSON.stringify(eventoParaJson(eventoDeFatura("invoice.paid", faturaStripe())));
    expect(json).not.toMatch(/email|customer_name|address|phone/i);
    expect(Object.keys(eventoParaJson(eventoDeFatura("invoice.paid", faturaStripe())).objeto as object).sort()).toEqual([
      "amountDueCents", "amountPaidCents", "currency", "customerId", "dueDate", "empresaIdMeta", "hostedInvoiceUrl", "id", "livemode", "paidAt", "periodEnd", "periodStart", "status", "subscriptionId",
    ]);
  });

  it("JSON inválido ou incompleto => null", () => {
    for (const lixo of [null, "x", 1, {}, { id: "e", type: "t", created: "2026-01-01", livemode: false, kind: "assinatura", objeto: null }, { id: "e", type: "t", created: "2026-01-01", livemode: false, kind: "novo", objeto: {} }, { id: "e", type: "t", created: 5, livemode: false, kind: "outro" }]) {
      expect(eventoDeJson(lixo)).toBeNull();
    }
  });

  it("cliente e empresa do metadata do evento", () => {
    expect(clienteDoEvento(eventoDeAssinatura("x", assinaturaStripe()))).toBe("cus_1");
    expect(empresaMetaDoEvento(eventoDeAssinatura("x", assinaturaStripe({ empresaIdMeta: 4 })))).toBe(4);
    expect(clienteDoEvento(eventoOutro("x"))).toBeNull();
    expect(empresaMetaDoEvento(eventoOutro("x"))).toBeNull();
    expect(clienteDoEvento(eventoDeCheckout({ customerId: null }))).toBeNull();
  });
});
