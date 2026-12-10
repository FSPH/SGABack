import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCobrancaHarness, NOW, type CobrancaHarness } from "../../../test/cobrancaFakes.ts";
import { FakePaymentGateway } from "../../../test/fakePaymentGateway.ts";
import { assinaturaStripe, corpoDoEvento, eventoDeAssinatura, eventoDeCheckout, eventoDeFatura, eventoOutro, faturaStripe, semearModulo } from "../../../test/stripeFixtures.ts";
import { GatewayError, WebhookAssinaturaInvalidaError } from "../domain/errors.ts";
import { eventoParaJson, type EventoStripe } from "../domain/stripeModelos.ts";
import { EVENTO_DE_CHECKOUT, EVENTOS_DE_ASSINATURA, EVENTOS_DE_FATURA } from "./WebhookService.ts";

let gw: FakePaymentGateway;
let h: CobrancaHarness;
let invalidados: number[];

const DIA = 86_400_000;
const enviar = (e: EventoStripe, assinatura: string | undefined = "valid") => h.cobranca.services.webhook.receber(corpoDoEvento(e), assinatura);
const conta = () => h.store.contas[0];
const evento = (id: string) => h.store.eventos.get(id)!;

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  gw = new FakePaymentGateway();
  h = createCobrancaHarness({ gateway: gw });
  semearModulo(h.store, "chamada", 9900, { permissionModules: ["app.acessar"] });
  semearModulo(h.store, "captacao", 4900, { permissionModules: ["captacao.atendimento"] });
  await h.cobranca.avaliacao.garantirConta(1); // TRIAL
  h.store.patchConta(1, { stripeCustomerId: "cus_1" });
  invalidados = [];
  const original = h.cobranca.gate.invalidar.bind(h.cobranca.gate);
  h.cobranca.gate.invalidar = (id: number) => (invalidados.push(id), original(id));
});

describe("assinatura do webhook", () => {
  it("inválida => erro, NENHUMA escrita (nem evento, nem lock, nem conta) e nenhuma ida ao Stripe", async () => {
    const e = eventoDeAssinatura("customer.subscription.updated", assinaturaStripe());
    await expect(enviar(e, "forjada")).rejects.toBeInstanceOf(WebhookAssinaturaInvalidaError);
    await expect(h.cobranca.services.webhook.receber(corpoDoEvento(e), undefined)).rejects.toBeInstanceOf(WebhookAssinaturaInvalidaError);
    expect(h.store.eventos.size).toBe(0);
    expect(h.store.locks).toEqual([]);
    expect(h.store.subs).toEqual([]);
    expect(conta().factsVerifiedAt).toBeNull();
    expect(gw.calls.map((c) => c.op)).toEqual(["verificarEvento", "verificarEvento"]);
  });

  it("sem gateway (cobrança desligada ou sem chaves) => indisponível, nada gravado", async () => {
    const off = createCobrancaHarness();
    await expect(off.cobranca.services.webhook.receber("{}", "valid")).rejects.toMatchObject({ kind: "unavailable" });
    expect(off.store.eventos.size).toBe(0);
  });
});

describe("livemode", () => {
  it("evento de outro modo é descartado (IGNORED) sem tocar assinatura/fatura nem o Stripe", async () => {
    const e = eventoDeAssinatura("customer.subscription.updated", assinaturaStripe({ livemode: true }), { livemode: true, id: "evt_live" });
    expect(await enviar(e)).toBe("ignorado");
    expect(evento("evt_live")).toMatchObject({ status: "IGNORED", lastError: "livemode_divergente" });
    expect(h.store.subs).toEqual([]);
    expect(gw.chamadas("obterAssinatura")).toEqual([]);
    // reentrega do descartado: continua ignorado e não duplica o registro
    expect(await enviar(e)).toBe("ignorado");
    expect(h.store.eventos.size).toBe(1);
  });
});

describe("idempotência e reentrega", () => {
  it("evento novo: grava assinatura com itens do catálogo, marca fatos verificados, reavalia (TRIAL => ATIVA), invalida o cache e marca PROCESSED", async () => {
    gw.assinaturas.set("sub_1", assinaturaStripe());
    const e = eventoDeAssinatura("customer.subscription.created", assinaturaStripe({ status: "incomplete" }), { id: "evt_1" });
    expect(await enviar(e)).toBe("processado");
    expect(h.store.subs).toHaveLength(1);
    expect(h.store.subs[0]).toMatchObject({ stripeSubscriptionId: "sub_1", status: "active", collectionMethod: "charge_automatically", itens: [{ stripePriceId: "price_chamada", quantity: 1 }] });
    expect(h.store.subs[0].itens[0].moduloId).toBe(h.store.modulos[0].id);
    expect(conta().factsVerifiedAt).toEqual(NOW);
    expect(conta().accessState).toBe("ATIVA");
    expect(h.store.historico.at(-1)).toMatchObject({ de: "TRIAL", para: "ATIVA", source: "stripe", reason: "stripe:customer.subscription.created" });
    expect(invalidados.filter((id) => id === 1).length).toBeGreaterThanOrEqual(2);
    expect(evento("evt_1")).toMatchObject({ status: "PROCESSED", attempts: 1, lastError: null });
    expect(h.store.locks).toEqual([1]);
  });

  it("duplicado já PROCESSED => 'duplicado' sem refazer nada (nem Stripe, nem escrita)", async () => {
    gw.assinaturas.set("sub_1", assinaturaStripe());
    const e = eventoDeAssinatura("customer.subscription.updated", assinaturaStripe(), { id: "evt_dup" });
    await enviar(e);
    const antes = { chamadas: gw.calls.length, locks: h.store.locks.length, historico: h.store.historico.length };
    expect(await enviar(e)).toBe("duplicado");
    expect(gw.calls.length).toBe(antes.chamadas + 1); // só a verificação da assinatura
    expect(h.store.locks.length).toBe(antes.locks);
    expect(h.store.historico.length).toBe(antes.historico);
    expect(evento("evt_dup").attempts).toBe(1);
  });

  it("falha => FAILED + exceção (500 para o Stripe reentregar); a reentrega reprocessa e conclui", async () => {
    gw.assinaturas.set("sub_1", assinaturaStripe());
    gw.falhar("obterAssinatura", new Error("conexão caiu ao ler") as never, true);
    const e = eventoDeAssinatura("customer.subscription.updated", assinaturaStripe(), { id: "evt_f" });
    await expect(enviar(e)).rejects.toThrow("conexão caiu");
    expect(evento("evt_f")).toMatchObject({ status: "FAILED", attempts: 1, lastError: "Error" });
    expect(h.store.subs).toEqual([]);
    expect(await enviar(e)).toBe("processado");
    expect(evento("evt_f")).toMatchObject({ status: "PROCESSED", attempts: 2, lastError: null });
    expect(h.store.subs).toHaveLength(1);
  });

  it("last_error guarda só nome/código do erro, nunca a mensagem (que pode ter dados)", async () => {
    gw.falhar("obterAssinatura", Object.assign(new Error("cliente joao@x.com"), { name: "PrismaClientKnownRequestError", code: "P2002" }) as never, true);
    await expect(enviar(eventoDeAssinatura("customer.subscription.updated", assinaturaStripe(), { id: "evt_e" }))).rejects.toThrow();
    expect(evento("evt_e").lastError).toBe("PrismaClientKnownRequestError:P2002");
    expect(JSON.stringify([...h.store.eventos.values()].map((x) => x.lastError))).not.toContain("joao");
  });

  it("Stripe fora do ar no fetch-latest => usa o payload do evento (assinatura) e conclui", async () => {
    gw.falhar("obterAssinatura", new GatewayError("api_error", true));
    const e = eventoDeAssinatura("customer.subscription.updated", assinaturaStripe({ status: "past_due" }), { id: "evt_p" });
    expect(await enviar(e)).toBe("processado");
    expect(h.store.subs[0].status).toBe("past_due");
  });

  it("Stripe fora do ar e sem payload (checkout/fatura sem objeto) => relança (FAILED) quando o erro não é do gateway com payload", async () => {
    gw.falhar("obterFatura", new GatewayError("api_error", true));
    gw.assinaturas.set("sub_1", assinaturaStripe());
    const e = eventoDeFatura("invoice.paid", faturaStripe({ status: "paid", amountPaidCents: 9900 }), { id: "evt_i" });
    expect(await enviar(e)).toBe("processado"); // fatura usa o payload como fallback
    expect(h.store.invoices[0].record.status).toBe("paid");
    gw.falhar("obterAssinatura", new GatewayError("api_error", true));
    const c = eventoDeCheckout({}, { id: "evt_c" });
    await expect(enviar(c)).rejects.toBeInstanceOf(GatewayError);
    expect(evento("evt_c").status).toBe("FAILED");
  });
});

describe("ordem não confiável (guarda monotônica por stripe_updated_at)", () => {
  it("evento ANTIGO chegando depois do novo, com o Stripe fora do ar, não regride o estado", async () => {
    gw.falhar("obterAssinatura", new GatewayError("api_error", true));
    const novo = eventoDeAssinatura("customer.subscription.deleted", assinaturaStripe({ status: "canceled", canceledAt: NOW }), { id: "evt_novo", created: new Date(NOW.getTime() + 20_000) });
    const antigo = eventoDeAssinatura("customer.subscription.updated", assinaturaStripe({ status: "active" }), { id: "evt_antigo", created: new Date(NOW.getTime() + 10_000) });
    await enviar(novo);
    expect(h.store.subs[0].status).toBe("canceled");
    expect(await enviar(antigo)).toBe("processado"); // processado, mas descartado pela guarda
    expect(h.store.subs[0].status).toBe("canceled");
    expect(h.store.subs[0].stripeUpdatedAt).toEqual(new Date(NOW.getTime() + 20_000));
  });

  it("com o Stripe no ar, o evento atrasado lê o objeto MAIS RECENTE (o estado real, não o do payload velho)", async () => {
    gw.assinaturas.set("sub_1", assinaturaStripe({ status: "canceled", canceledAt: NOW }));
    const velho = eventoDeAssinatura("customer.subscription.updated", assinaturaStripe({ status: "active" }), { created: new Date(NOW.getTime() - 3_600_000) });
    await enviar(velho);
    expect(h.store.subs[0].status).toBe("canceled");
  });

  it("fatura: pago antes do 'finalized' atrasado — o 'open' velho nunca reabre a fatura paga", async () => {
    gw.falhar("obterFatura", new GatewayError("api_error", true));
    gw.assinaturas.set("sub_1", assinaturaStripe());
    await enviar(eventoDeFatura("invoice.paid", faturaStripe({ status: "paid", amountPaidCents: 9900, amountDueCents: 0 }), { created: new Date(NOW.getTime() + 60_000) }));
    await enviar(eventoDeFatura("invoice.finalized", faturaStripe({ status: "open" }), { created: new Date(NOW.getTime() + 1_000) }));
    expect(h.store.invoices[0].record).toMatchObject({ status: "paid", amountPaidCents: 9900 });
  });
});

describe("empresa do evento", () => {
  it("cliente desconhecido => IGNORED (200), nada gravado", async () => {
    const e = eventoDeAssinatura("customer.subscription.updated", assinaturaStripe({ customerId: "cus_outro", empresaIdMeta: null }), { id: "evt_x" });
    expect(await enviar(e)).toBe("ignorado");
    expect(evento("evt_x").status).toBe("IGNORED");
    expect(h.store.subs).toEqual([]);
    expect(h.store.locks).toEqual([]);
  });

  it("cliente desconhecido MAS com metadata.empresa_id => FAILED (inconsistência a investigar, o Stripe reentrega)", async () => {
    const e = eventoDeAssinatura("customer.subscription.updated", assinaturaStripe({ customerId: "cus_outro", empresaIdMeta: 1 }), { id: "evt_y" });
    await expect(enviar(e)).rejects.toThrow(/cliente desconhecido/);
    expect(evento("evt_y").status).toBe("FAILED");
  });

  it("metadata.empresa_id divergente da empresa do cliente => FAILED + log, nenhuma escrita (isolamento entre empresas)", async () => {
    const e = eventoDeAssinatura("customer.subscription.updated", assinaturaStripe({ empresaIdMeta: 2 }), { id: "evt_z" });
    await expect(enviar(e)).rejects.toThrow(/diverge/);
    expect(evento("evt_z")).toMatchObject({ status: "FAILED", lastError: "DivergenciaDeEmpresaError" });
    expect(h.store.subs).toEqual([]);
    expect(conta().factsVerifiedAt).toBeNull();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("metadata.empresa_id=2"));
  });

  it("cada evento só mexe na conta do SEU cliente (duas empresas)", async () => {
    await h.cobranca.avaliacao.garantirConta(2);
    h.store.patchConta(2, { stripeCustomerId: "cus_2" });
    gw.assinaturas.set("sub_2", assinaturaStripe({ id: "sub_2", customerId: "cus_2", empresaIdMeta: 2 }));
    await enviar(eventoDeAssinatura("customer.subscription.created", assinaturaStripe({ id: "sub_2", customerId: "cus_2", empresaIdMeta: 2 })));
    expect(h.store.subs).toHaveLength(1);
    expect(h.store.subs[0].contaId).toBe(h.store.contas[1].id);
    expect(h.store.contas[0].factsVerifiedAt).toBeNull();
    expect(h.store.locks).toEqual([2]);
  });
});

describe("handlers por tipo (Strategy)", () => {
  it("trata exatamente os 11 tipos pedidos", () => {
    expect([...EVENTOS_DE_ASSINATURA, ...EVENTOS_DE_FATURA, EVENTO_DE_CHECKOUT].sort()).toEqual([
      "checkout.session.completed", "customer.subscription.created", "customer.subscription.deleted", "customer.subscription.trial_will_end", "customer.subscription.updated",
      "invoice.finalized", "invoice.marked_uncollectible", "invoice.paid", "invoice.payment_action_required", "invoice.payment_failed", "invoice.voided",
    ]);
  });

  it.each([...EVENTOS_DE_ASSINATURA, ...EVENTOS_DE_FATURA, EVENTO_DE_CHECKOUT])("%s tem handler (nunca cai em IGNORED por falta de handler)", async (tipo) => {
    gw.assinaturas.set("sub_1", assinaturaStripe());
    gw.faturas.set("in_1", faturaStripe());
    const e = tipo.startsWith("invoice.") ? eventoDeFatura(tipo, faturaStripe()) : tipo.startsWith("checkout.") ? eventoDeCheckout() : eventoDeAssinatura(tipo, assinaturaStripe());
    expect(await enviar(e)).toBe("processado");
  });

  it.each(["customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted", "customer.subscription.trial_will_end"])("%s sincroniza a assinatura", async (type) => {
    gw.assinaturas.set("sub_1", assinaturaStripe({ status: type.endsWith("deleted") ? "canceled" : "active" }));
    expect(await enviar(eventoDeAssinatura(type, assinaturaStripe()))).toBe("processado");
    expect(h.store.subs[0].status).toBe(type.endsWith("deleted") ? "canceled" : "active");
  });

  it.each([
    ["invoice.finalized", "open"], ["invoice.paid", "paid"], ["invoice.payment_failed", "open"], ["invoice.payment_action_required", "open"], ["invoice.voided", "void"], ["invoice.marked_uncollectible", "uncollectible"],
  ] as const)("%s sincroniza a fatura (e a assinatura ANTES, ligando uma à outra)", async (type, status) => {
    gw.assinaturas.set("sub_1", assinaturaStripe());
    gw.faturas.set("in_1", faturaStripe({ status }));
    expect(await enviar(eventoDeFatura(type, faturaStripe({ status: "draft" })))).toBe("processado");
    expect(h.store.invoices[0]).toMatchObject({ assinaturaId: h.store.subs[0].id, record: { status, amountDueCents: 9900 } });
  });

  it("checkout.session.completed: sincroniza a assinatura criada; sem assinatura só confere os fatos", async () => {
    gw.assinaturas.set("sub_1", assinaturaStripe());
    expect(await enviar(eventoDeCheckout())).toBe("processado");
    expect(h.store.subs).toHaveLength(1);
    expect(conta().accessState).toBe("ATIVA");
    h.store.patchConta(1, { factsVerifiedAt: null });
    expect(await enviar(eventoDeCheckout({ subscriptionId: null }))).toBe("processado");
    expect(conta().factsVerifiedAt).toEqual(NOW);
  });

  it("tipo sem handler => IGNORED; objeto sumido no Stripe e sem payload útil => só confere fatos", async () => {
    expect(await enviar(eventoOutro("charge.refunded", { id: "evt_o" }))).toBe("ignorado");
    expect(evento("evt_o").status).toBe("IGNORED");
    expect(await enviar(eventoDeCheckout({ subscriptionId: "sub_inexistente" }))).toBe("processado");
    expect(h.store.subs).toEqual([]);
  });

  it("item cujo preço não está no catálogo é ignorado (com aviso); o resto da assinatura é gravado", async () => {
    gw.assinaturas.set("sub_1", assinaturaStripe({ itens: [{ id: "si_1", priceId: "price_chamada", quantity: 1 }, { id: "si_2", priceId: "price_estranho", quantity: 1 }] }));
    await enviar(eventoDeAssinatura("customer.subscription.updated", assinaturaStripe()));
    expect(h.store.subs[0].itens).toHaveLength(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("sem preço no catálogo"));
  });

  it("moeda diferente de BRL viola o CHECK => FAILED (não grava valor errado)", async () => {
    gw.assinaturas.set("sub_1", assinaturaStripe());
    gw.faturas.set("in_1", faturaStripe({ currency: "usd" }));
    await expect(enviar(eventoDeFatura("invoice.finalized", faturaStripe()))).rejects.toThrow(/moeda/);
    expect(h.store.invoices).toEqual([]);
  });
});

describe("reavaliação imediata e régua", () => {
  const preparar = async (diasDeAtraso: number) => {
    gw.assinaturas.set("sub_1", assinaturaStripe({ status: "past_due" }));
    gw.faturas.set("in_1", faturaStripe({ dueDate: new Date(NOW.getTime() - diasDeAtraso * DIA) }));
    return enviar(eventoDeFatura("invoice.payment_failed", faturaStripe()));
  };

  it.each([[0, "AVISO"], [9, "AVISO"], [10, "RESTRITA"], [29, "RESTRITA"], [30, "SUSPENSA"], [59, "SUSPENSA"], [60, "CORTADA"]] as const)("fatura em aberto vencida há %i dias => %s (régua padrão)", async (dias, estado) => {
    await preparar(dias);
    expect(conta().accessState).toBe(estado);
  });

  it("PAGAMENTO melhora o estado na hora: RESTRITA => ATIVA, e o cache do gate é invalidado (escrita volta a ser permitida)", async () => {
    await preparar(12);
    expect(conta().accessState).toBe("RESTRITA");
    expect((await h.cobranca.gate.check(1, "admin_escrita")).allowed).toBe(false);
    gw.assinaturas.set("sub_1", assinaturaStripe());
    gw.faturas.set("in_1", faturaStripe({ status: "paid", amountPaidCents: 9900, amountDueCents: 0, paidAt: NOW }));
    await enviar(eventoDeFatura("invoice.paid", faturaStripe({ status: "paid" })));
    expect(conta().accessState).toBe("ATIVA");
    expect(h.store.historico.at(-1)).toMatchObject({ de: "RESTRITA", para: "ATIVA", source: "stripe" });
    expect((await h.cobranca.gate.check(1, "admin_escrita")).allowed).toBe(true);
  });

  it("só piora com fatos frescos: sem verificação recente o webhook ainda os renova (facts_verified_at = agora)", async () => {
    h.store.patchConta(1, { factsVerifiedAt: new Date(NOW.getTime() - 400 * 3_600_000) });
    await preparar(12);
    expect(conta().factsVerifiedAt).toEqual(NOW);
    expect(conta().accessState).toBe("RESTRITA");
  });
});

describe("reprocessar (payload minimizado)", () => {
  it("reprocessa a partir do JSON gravado; payload inválido é ignorado", async () => {
    gw.assinaturas.set("sub_1", assinaturaStripe());
    const e = eventoDeAssinatura("customer.subscription.updated", assinaturaStripe(), { id: "evt_r" });
    expect(await h.cobranca.services.webhook.reprocessar(eventoParaJson(e))).toBe("processado");
    expect(await h.cobranca.services.webhook.reprocessar({ lixo: true })).toBe("ignorado");
  });
});
