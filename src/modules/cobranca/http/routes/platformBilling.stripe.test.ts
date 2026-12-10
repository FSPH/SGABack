import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { errorHandler } from "../../../../platform/http/errorHandler.ts";
import { createCobrancaHarness, NOW, type CobrancaHarness } from "../../../../test/cobrancaFakes.ts";
import { FakePaymentGateway } from "../../../../test/fakePaymentGateway.ts";
import { assinaturaStripe, faturaStripe, semearModulo } from "../../../../test/stripeFixtures.ts";
import { GatewayError } from "../../domain/errors.ts";

vi.mock("../../../../platform/auth/authMiddleware.ts", async () => ({ default: (await import("../../../../test/fakeAuth.ts")).fakeAuthMiddleware }));

let gw: FakePaymentGateway;
let h: CobrancaHarness;
let app: Hono;

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  gw = new FakePaymentGateway();
  h = createCobrancaHarness({ gateway: gw });
  app = new Hono();
  app.route("/api/platform/billing", h.cobranca.routers.platform);
  app.onError(errorHandler);
});

const ok = (method: string, path: string, body?: unknown, user = 1) =>
  app.request(`/api/platform/billing${path}`, {
    method, headers: { "content-type": "application/json", "x-user": JSON.stringify({ id: user }), "x-perms": "plataforma.cobranca.gerir" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const json = async (r: Response) => (await r.json()) as any;

describe("catálogo: Stripe (rotas do super-admin)", () => {
  it("POST /modulos já devolve o estado de sincronização; POST /modulos/:id/sincronizar tenta de novo e devolve o módulo", async () => {
    gw.falhar("criarProduto", new GatewayError("api_connection", true), true);
    const criado = await json(await ok("POST", "/modulos", { code: "analytics", nome: "Analytics" }));
    expect(criado).toMatchObject({ stripeProductId: null, stripeSyncError: "api_connection", stripeSincronizado: false });
    const r = await ok("POST", `/modulos/${criado.id}/sincronizar`);
    expect(r.status).toBe(200);
    expect(await json(r)).toMatchObject({ stripeProductId: "prod_analytics", stripeSyncError: null, stripeSincronizado: true });
  });

  it("POST /modulos/:id/precos devolve stripePriceId; módulo só conta como sincronizado com o preço vigente também sincronizado", async () => {
    const m = await json(await ok("POST", "/modulos", { code: "chamada", nome: "Chamada" }));
    gw.falhar("criarPreco", new GatewayError("rate_limit", true), true);
    const preco = await json(await ok("POST", `/modulos/${m.id}/precos`, { amountCents: 9900, motivo: "lançamento" }));
    expect(preco).toMatchObject({ stripePriceId: null, stripeSyncError: "rate_limit" });
    expect((await json(await ok("GET", "/modulos"))).items[0]).toMatchObject({ stripeSincronizado: false });
    const sinc = await json(await ok("POST", `/modulos/${m.id}/sincronizar`));
    expect(sinc).toMatchObject({ stripeSincronizado: true, precoAtual: { stripePriceId: expect.stringMatching(/^price_/) } });
  });

  it("sincronizar: módulo inexistente 404; falha do Stripe 502", async () => {
    expect((await ok("POST", "/modulos/999/sincronizar")).status).toBe(404);
    const m = await json(await ok("POST", "/modulos", { code: "chamada", nome: "Chamada" }));
    h.store.modulos[0] = { ...h.store.modulos[0], stripeProductId: null };
    gw.falhar("criarProduto", new GatewayError("x"), true);
    expect((await ok("POST", `/modulos/${m.id}/sincronizar`)).status).toBe(502);
  });
});

describe("POST /empresas/:id/reconciliar", () => {
  beforeEach(async () => {
    semearModulo(h.store, "chamada", 9900, { permissionModules: ["app.acessar"] });
    await h.cobranca.avaliacao.garantirConta(1);
    h.store.patchConta(1, { stripeCustomerId: "cus_1" });
  });

  it("corrige a deriva (grava o que o Stripe diz), lista as divergências, reavalia e audita", async () => {
    gw.assinaturas.set("sub_1", assinaturaStripe());
    gw.faturas.set("in_1", faturaStripe({ status: "paid", amountDueCents: 0, amountPaidCents: 9900, paidAt: NOW }));
    const r = await ok("POST", "/empresas/1/reconciliar", undefined, 4);
    expect(r.status).toBe(200);
    const corpo = await json(r);
    expect(corpo).toMatchObject({ semClienteStripe: false, estadoAnterior: "TRIAL", estado: "ATIVA", eventosReprocessados: 0, eventosComFalha: 0 });
    expect(corpo.divergencias.map((d: any) => `${d.tipo}:${d.campo}`).sort()).toEqual(["assinatura:collection_method", "assinatura:itens", "assinatura:status", "fatura:amount_due", "fatura:amount_paid", "fatura:status"]);
    expect(h.store.subs[0].status).toBe("active");
    expect(h.store.invoices[0].record).toMatchObject({ status: "paid", amountPaidCents: 9900 });
    expect(h.store.contas[0].factsVerifiedAt).toEqual(NOW);
    expect(h.store.historico.some((x) => x.reason === "reconciliacao_divergencia" && x.actorUserId === 4 && x.source === "super_admin")).toBe(true);
    expect(h.store.audit.at(-1)).toMatchObject({ empresaId: 1, actorUserId: 4, action: "conta.reconciliada" });
  });

  it("sem deriva: nenhuma divergência registrada; segunda reconciliação não acha nada", async () => {
    gw.assinaturas.set("sub_1", assinaturaStripe());
    await ok("POST", "/empresas/1/reconciliar");
    const historico = h.store.historico.length;
    const r = await json(await ok("POST", "/empresas/1/reconciliar"));
    expect(r.divergencias).toEqual([]);
    expect(h.store.historico.filter((x) => x.reason === "reconciliacao_divergencia")).toHaveLength(1);
    expect(h.store.historico.length).toBeGreaterThanOrEqual(historico);
  });

  it("fatura local ainda aberta que sumiu da listagem recente é conferida uma a uma (paga fora do nosso radar)", async () => {
    await h.uow.repos.faturas.aplicar(h.store.contas[0].id, null, faturaStripe({ id: "in_velha", status: "open" }), new Date(NOW.getTime() - 86_400_000));
    gw.faturas.set("in_velha", faturaStripe({ id: "in_velha", status: "paid", amountPaidCents: 9900, amountDueCents: 0 }));
    // a listagem recente não a traz
    const listar = gw.listarFaturas.bind(gw);
    gw.listarFaturas = async (...a) => { await listar(...a); return []; };
    const r = await json(await ok("POST", "/empresas/1/reconciliar"));
    expect(r.divergencias.map((d: any) => `${d.id}:${d.campo}`)).toContain("in_velha:status");
    expect(h.store.invoices[0].record.status).toBe("paid");
  });

  it("reprocessa eventos FAILED do cliente (e só dele)", async () => {
    gw.assinaturas.set("sub_1", assinaturaStripe());
    const { eventoDeAssinatura } = await import("../../../../test/stripeFixtures.ts");
    const propria = eventoDeAssinatura("customer.subscription.updated", assinaturaStripe(), { id: "evt_falho" });
    const alheia = eventoDeAssinatura("customer.subscription.updated", assinaturaStripe({ id: "sub_9", customerId: "cus_9", empresaIdMeta: null }), { id: "evt_alheio" });
    for (const e of [propria, alheia]) {
      await h.uow.repos.eventos.registrar(e, "RECEIVED");
      await h.uow.repos.eventos.marcar(e.id, "FAILED", "Error", NOW);
    }
    const r = await json(await ok("POST", "/empresas/1/reconciliar"));
    expect(r).toMatchObject({ eventosReprocessados: 1, eventosComFalha: 0 });
    expect(h.store.eventos.get("evt_falho")?.status).toBe("PROCESSED");
    expect(h.store.eventos.get("evt_alheio")?.status).toBe("FAILED");
  });

  it("falha ao reprocessar não derruba a reconciliação: conta em eventosComFalha", async () => {
    const { eventoDeCheckout } = await import("../../../../test/stripeFixtures.ts");
    const e = eventoDeCheckout({}, { id: "evt_ruim" });
    await h.uow.repos.eventos.registrar(e, "RECEIVED");
    await h.uow.repos.eventos.marcar(e.id, "FAILED", "Error", NOW);
    // o reprocesso do checkout precisa do Stripe, que agora falha (a reconciliação em si lê assinaturas/faturas antes)
    gw.falhar("obterAssinatura", new GatewayError("api_error", true));
    const r = await json(await ok("POST", "/empresas/1/reconciliar"));
    expect(r).toMatchObject({ eventosReprocessados: 0, eventosComFalha: 1 });
  });

  it("empresa sem conta => 404; sem cliente no Stripe => resposta vazia sem chamar o Stripe; Stripe fora => 502", async () => {
    expect((await ok("POST", "/empresas/77/reconciliar")).status).toBe(404);
    h.store.patchConta(1, { stripeCustomerId: null });
    expect(await json(await ok("POST", "/empresas/1/reconciliar"))).toMatchObject({ semClienteStripe: true, divergencias: [] });
    expect(gw.chamadas("listarAssinaturas")).toHaveLength(0);
    h.store.patchConta(1, { stripeCustomerId: "cus_1" });
    gw.falhar("listarAssinaturas", new GatewayError("api_connection", true), true);
    expect((await ok("POST", "/empresas/1/reconciliar")).status).toBe(502);
  });

  it("outra empresa não é afetada", async () => {
    await h.cobranca.avaliacao.garantirConta(2);
    gw.assinaturas.set("sub_1", assinaturaStripe());
    await ok("POST", "/empresas/1/reconciliar");
    expect(h.store.contas[1].factsVerifiedAt).toBeNull();
    expect(h.store.locks).toEqual([1]);
  });
});
