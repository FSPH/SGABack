import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCobrancaHarness, type CobrancaHarness } from "../../../test/cobrancaFakes.ts";
import { FakePaymentGateway } from "../../../test/fakePaymentGateway.ts";
import { GatewayError } from "../domain/errors.ts";

let gw: FakePaymentGateway;
let h: CobrancaHarness;
const svc = () => h.cobranca.services.catalogo;
const ATOR = 9;
const modulo = (over: Record<string, unknown> = {}) => ({ code: "analytics", nome: "Analytics", descricao: "Relatórios", permissionModules: ["analytics.ler"], ...over }) as Parameters<ReturnType<typeof svc>["criar"]>[1];

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  gw = new FakePaymentGateway();
  h = createCobrancaHarness({ gateway: gw });
});

describe("sincronização do catálogo com o Stripe", () => {
  it("criar módulo cria o Product (idempotency key estável) e grava o id", async () => {
    const m = await svc().criar(ATOR, modulo());
    expect(gw.chamadas("criarProduto")[0].args).toEqual({ codigo: "analytics", nome: "Analytics", descricao: "Relatórios", chaveIdempotencia: "modulo-analytics-product" });
    expect(m).toMatchObject({ stripeProductId: "prod_analytics", stripeSyncError: null });
    expect(gw.chamadas("criarPreco")).toHaveLength(0); // sem preço ainda
  });

  it("novo preço cria o Price (BRL mensal, centavos inteiros, chave por versão) e grava stripe_price_id; o antigo não é tocado", async () => {
    const m = await svc().criar(ATOR, modulo());
    const v1 = await svc().novoPreco(ATOR, m.id, { amountCents: 9900, motivo: "lançamento" });
    expect(gw.chamadas("criarPreco")[0].args).toEqual({ productId: "prod_analytics", amountCents: 9900, chaveIdempotencia: `preco-${v1.id}-price` });
    expect(v1.stripePriceId).toMatch(/^price_/);
    const v2 = await svc().novoPreco(ATOR, m.id, { amountCents: 12_900, motivo: "reajuste" });
    expect(gw.chamadas("criarPreco")).toHaveLength(2);
    const historico = await svc().listarPrecos(m.id);
    expect(historico.map((p) => [p.amountCents, p.isCurrent, p.stripePriceId !== null])).toEqual([[12_900, true, true], [9900, false, true]]);
    expect(v2.stripePriceId).not.toBe(v1.stripePriceId);
  });

  it("tolerante a falha: o módulo é criado e fica PENDENTE com o código do erro (não a mensagem); a criação não falha", async () => {
    gw.falhar("criarProduto", new GatewayError("api_connection", true));
    const m = await svc().criar(ATOR, modulo());
    expect(m).toMatchObject({ code: "analytics", stripeProductId: null, stripeSyncError: "api_connection" });
    expect(h.store.audit.map((a) => a.action)).toEqual(["modulo.criado"]);
  });

  it("falha ao criar o Price: o preço fica gravado e pendente; o 'sincronizar' resolve depois", async () => {
    const m = await svc().criar(ATOR, modulo());
    gw.falhar("criarPreco", new GatewayError("rate_limit", true), true);
    const p = await svc().novoPreco(ATOR, m.id, { amountCents: 9900, motivo: "lançamento" });
    expect(p).toMatchObject({ amountCents: 9900, isCurrent: true, stripePriceId: null, stripeSyncError: "rate_limit" });
    const sincronizado = await svc().sincronizar(ATOR, m.id);
    expect(sincronizado.precoAtual).toMatchObject({ stripePriceId: expect.stringMatching(/^price_/), stripeSyncError: null });
    expect(h.store.audit.at(-1)).toMatchObject({ action: "modulo.sincronizado", actorUserId: ATOR });
  });

  it("sincronizar cria Product e Price pendentes de uma vez, e é idempotente (nada a fazer quando já sincronizado)", async () => {
    // módulo "legado" (como o semeado pela migration): sem ids do Stripe
    h.store.modulos.push({ id: 90, code: "chamada", nome: "Chamada", descricao: null, permissionModules: [], ativo: true, ordem: 1, stripeProductId: null, stripeSyncError: null, createdAt: new Date(), updatedAt: new Date() });
    h.store.precos.push({ id: 91, moduloId: 90, amountCents: 9900, currency: "brl", interval: "month", isCurrent: true, motivo: "x", createdBy: null, stripePriceId: null, stripeSyncError: null, createdAt: new Date() });
    const r = await svc().sincronizar(ATOR, 90);
    expect(r).toMatchObject({ stripeProductId: "prod_chamada", precoAtual: { stripePriceId: expect.stringMatching(/^price_/) } });
    await svc().sincronizar(ATOR, 90);
    expect(gw.chamadas("criarProduto")).toHaveLength(1);
    expect(gw.chamadas("criarPreco")).toHaveLength(1);
  });

  it("sincronizar com falha => 502 (STRIPE_SYNC_FAILED) sem vazar detalhe, e grava o código; módulo inexistente => 404; sem gateway => 503", async () => {
    const m = await svc().criar(ATOR, modulo());
    await svc().novoPreco(ATOR, m.id, { amountCents: 100, motivo: "teste ok" });
    h.store.precos[0] = { ...h.store.precos[0], stripePriceId: null };
    gw.falhar("criarPreco", new GatewayError("invalid_request", false), true);
    await expect(svc().sincronizar(ATOR, m.id)).rejects.toMatchObject({ kind: "upstream", code: "STRIPE_SYNC_FAILED" });
    expect(h.store.precos[0].stripeSyncError).toBe("invalid_request");
    await expect(svc().sincronizar(ATOR, 12345)).rejects.toMatchObject({ kind: "not_found" });
    const off = createCobrancaHarness();
    await expect(off.cobranca.services.catalogo.sincronizar(ATOR, 1)).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("erro inesperado (não do gateway) em sincronizar propaga; no caminho tolerante só registra", async () => {
    gw.falhar("criarProduto", new Error("bug") as never);
    const m = await svc().criar(ATOR, modulo());
    expect(m.stripeSyncError).toBe("unknown");
    await expect(svc().sincronizar(ATOR, m.id)).rejects.toThrow("bug");
  });

  it("sem gateway (cobrança desligada) o catálogo funciona e tudo fica pendente", async () => {
    const off = createCobrancaHarness();
    const m = await off.cobranca.services.catalogo.criar(ATOR, modulo());
    expect(m).toMatchObject({ stripeProductId: null, stripeSyncError: null });
    const p = await off.cobranca.services.catalogo.novoPreco(ATOR, m.id, { amountCents: 100, motivo: "sem stripe" });
    expect(p.stripePriceId).toBeNull();
  });
});
