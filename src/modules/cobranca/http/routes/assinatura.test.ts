import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { errorHandler } from "../../../../platform/http/errorHandler.ts";
import { createCobrancaHarness, NOW, type CobrancaHarness } from "../../../../test/cobrancaFakes.ts";
import { FakePaymentGateway } from "../../../../test/fakePaymentGateway.ts";
import { assinaturaStripe, faturaStripe, semearModulo } from "../../../../test/stripeFixtures.ts";
import { GatewayError } from "../../domain/errors.ts";

// authMiddleware de teste: empresa/permissões/usuário vêm de cabeçalhos (a empresa REAL vem do token; o corpo/URL não escolhem a empresa).
vi.mock("../../../../platform/auth/authMiddleware.ts", () => ({
  default: async (c: any, next: () => Promise<void>) => {
    const empresa = c.req.header("x-empresa") ?? "1";
    c.set("auth", {
      userId: Number(c.req.header("x-user") ?? 7), empresaId: empresa === "null" ? null : Number(empresa), isSuperAdmin: empresa === "null",
      permissions: new Set((c.req.header("x-perms") ?? "assinatura.ler,assinatura.gerir").split(",").filter(Boolean)), displayName: "t", source: "local",
    });
    await next();
  },
}));

const BASE = "https://sga.exemplo.com.br";
let gw: FakePaymentGateway;
let h: CobrancaHarness;
let app: Hono;
const DIA = 86_400_000;

function montar(gateway: FakePaymentGateway | null, publicBaseUrl: string | null = BASE) {
  h = createCobrancaHarness({ gateway, publicBaseUrl });
  const a = new Hono();
  a.route("/api/admin/assinatura", h.cobranca.routers.assinatura);
  a.onError(errorHandler);
  return a;
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  gw = new FakePaymentGateway();
  app = montar(gw);
  semearModulo(h.store, "chamada", 9900, { permissionModules: ["app.acessar"] });
  semearModulo(h.store, "captacao", 4900, { permissionModules: ["captacao.atendimento"] });
});

const call = (method: string, path: string, o: { body?: unknown; empresa?: string; perms?: string; user?: number } = {}) =>
  app.request(`/api/admin/assinatura${path}`, {
    method,
    headers: { "content-type": "application/json", ...(o.empresa ? { "x-empresa": o.empresa } : {}), ...(o.perms !== undefined ? { "x-perms": o.perms } : {}), ...(o.user ? { "x-user": String(o.user) } : {}) },
    body: o.body === undefined || method === "GET" ? undefined : JSON.stringify(o.body),
  });
const json = async (r: Response) => (await r.json()) as any;
const conta = (empresaId = 1) => h.store.contas.find((c) => c.empresaId === empresaId)!;

/** Assinatura vigente local (como o webhook a gravaria) com os módulos dados. */
async function assinar(empresaId: number, codes: string[], o: { sub?: string; customer?: string; metodo?: "charge_automatically" | "send_invoice" } = {}) {
  const c = await h.cobranca.avaliacao.garantirConta(empresaId);
  // como o webhook deixaria: cliente gravado e fatos do Stripe frescos
  h.store.patchConta(empresaId, { stripeCustomerId: o.customer ?? `cus_${empresaId}`, factsVerifiedAt: NOW });
  const itens = codes.map((code, i) => {
    const m = h.store.modulos.find((x) => x.code === code)!;
    const p = h.store.precos.find((x) => x.moduloId === m.id)!;
    return { moduloId: m.id, precoId: p.id, stripeItemId: `si_${empresaId}_${i}`, stripePriceId: p.stripePriceId as string, quantity: 1 };
  });
  const snap = assinaturaStripe({ id: o.sub ?? `sub_${empresaId}`, customerId: o.customer ?? `cus_${empresaId}`, empresaIdMeta: empresaId, collectionMethod: o.metodo ?? "charge_automatically", itens: itens.map((i) => ({ id: i.stripeItemId, priceId: i.stripePriceId, quantity: 1 })) });
  gw.assinaturas.set(snap.id, snap);
  await h.uow.repos.assinaturas.aplicar(c.id, snap, itens, NOW);
  await h.cobranca.avaliacao.reavaliar(empresaId, { source: "stripe" });
  return snap;
}

describe("RBAC e escopo da empresa", () => {
  const ROTAS: Array<[string, string, unknown?]> = [
    ["GET", ""], ["GET", "/faturas"], ["GET", "/modulos"], ["POST", "/checkout", { modulos: ["chamada"], metodo: "cartao" }], ["POST", "/portal", {}], ["PUT", "/modulos", { modulos: ["chamada"] }],
  ];
  const MUTACOES = ROTAS.filter(([m, p]) => m !== "GET" && p !== "/portal"); // o portal não lê corpo

  it("sem permissão nenhuma => 403 em todas", async () => {
    for (const [m, p, body] of ROTAS) expect((await call(m, p, { perms: "", body })).status, `${m} ${p}`).toBe(403);
  });

  it("assinatura.ler só lê: GETs passam, mutações 403", async () => {
    for (const [m, p, body] of ROTAS) {
      const r = await call(m, p, { perms: "assinatura.ler", body });
      expect(r.status === 403, `${m} ${p}`).toBe(m !== "GET");
    }
  });

  it("assinatura.gerir sozinha também lê e muda (nunca 401/403)", async () => {
    for (const [m, p, body] of ROTAS) expect([401, 403], `${m} ${p}`).not.toContain((await call(m, p, { perms: "assinatura.gerir", body })).status);
  });

  it("permissões de outros módulos não substituem (usuarios.gerir, plataforma.cobranca.gerir)", async () => {
    for (const [m, p, body] of ROTAS) expect((await call(m, p, { perms: "usuarios.gerir,plataforma.cobranca.gerir,app.acessar", body })).status, `${m} ${p}`).toBe(403);
  });

  it("super-admin (sem empresa no token) => 403: não existe assinatura da plataforma", async () => {
    for (const [m, p, body] of ROTAS) expect((await call(m, p, { empresa: "null", body })).status, `${m} ${p}`).toBe(403);
  });

  it("IDOR: a empresa vem SÓ do token (corpo e query com outra empresa são recusados/ignorados)", async () => {
    await assinar(1, ["chamada"]);
    await assinar(2, ["captacao"]);
    for (const [m, p] of MUTACOES) {
      expect((await call(m, p, { empresa: "1", body: { modulos: ["chamada"], metodo: "cartao", empresaId: 2 } })).status, `${m} ${p} corpo`).toBe(400);
    }
    const proprio = await json(await call("GET", "?empresaId=2", { empresa: "1" }));
    expect(proprio.modulosContratados.map((m: any) => m.code)).toEqual(["chamada"]);
    const outro = await json(await call("GET", "", { empresa: "2" }));
    expect(outro.modulosContratados.map((m: any) => m.code)).toEqual(["captacao"]);
    expect((await json(await call("GET", "/modulos?empresaId=2", { empresa: "1" }))).items.find((m: any) => m.code === "captacao").contratado).toBe(false);
  });

  it("faturas: cada empresa só vê as suas", async () => {
    await assinar(1, ["chamada"]);
    await assinar(2, ["captacao"]);
    await h.uow.repos.faturas.aplicar(conta(1).id, null, faturaStripe({ id: "in_empresa1" }), NOW);
    await h.uow.repos.faturas.aplicar(conta(2).id, null, faturaStripe({ id: "in_empresa2" }), NOW);
    expect((await json(await call("GET", "/faturas", { empresa: "1" }))).items.map((f: any) => f.id)).toEqual(["in_empresa1"]);
    expect((await json(await call("GET", "/faturas", { empresa: "2" }))).items.map((f: any) => f.id)).toEqual(["in_empresa2"]);
  });

  it("PUT /modulos da empresa 1 não toca a assinatura da empresa 2", async () => {
    await assinar(1, ["chamada"]);
    await assinar(2, ["chamada"]);
    expect((await call("PUT", "/modulos", { empresa: "1", body: { modulos: ["chamada", "captacao"] } })).status).toBe(200);
    expect(gw.chamadas("alterarItens")).toHaveLength(1);
    expect((gw.chamadas("alterarItens")[0].args as any).subscriptionId).toBe("sub_1");
    expect(h.store.subs.find((s) => s.stripeSubscriptionId === "sub_2")!.itens).toHaveLength(1);
  });

  it("corpo inválido (JSON ruim, campo extra, corpo > 16 KB) => 400/413", async () => {
    expect((await call("POST", "/checkout", { body: { modulos: [], metodo: "cartao" } })).status).toBe(400);
    expect((await call("POST", "/checkout", { body: { modulos: ["chamada"], metodo: "dinheiro" } })).status).toBe(400);
    expect((await call("POST", "/checkout", { body: { modulos: ["chamada"], metodo: "boleto_pix", email: "nao-e-email" } })).status).toBe(400);
    expect((await call("POST", "/checkout")).status).toBe(400);
    expect((await call("PUT", "/modulos?preview=talvez", { body: { modulos: ["chamada"] } })).status).toBe(400);
    expect((await call("POST", "/checkout", { body: { modulos: ["chamada"], metodo: "cartao", lixo: "x".repeat(20_000) } })).status).toBe(413);
  });

  it("rate limit por empresa/usuário nas mutações (20/min) => 429", async () => {
    let ultimo = 0;
    for (let i = 0; i < 21; i++) ultimo = (await call("POST", "/portal", { empresa: "1" })).status;
    expect(ultimo).toBe(429);
    expect((await call("POST", "/portal", { empresa: "2" })).status).not.toBe(429);
  });
});

describe("GET / (estado, trial, módulos contratados, banner)", () => {
  it("empresa nova em TRIAL: banner de teste, sem assinatura, sem módulos", async () => {
    const r = await json(await call("GET", ""));
    expect(r).toMatchObject({ exempt: false, accessState: "TRIAL", assinatura: null, modulosContratados: [], totalMensalCents: 0, currency: "brl", integracaoDisponivel: true, faturaAberta: null });
    expect(r.banner).toMatchObject({ codigo: "TRIAL", nivel: "info" });
    expect(new Date(r.trialEndsAt).getTime()).toBe(NOW.getTime() + 14 * DIA);
  });

  it("com assinatura: módulos com preço contratado, total, método e fatura em aberto", async () => {
    await assinar(1, ["chamada", "captacao"]);
    await h.uow.repos.faturas.aplicar(conta().id, null, faturaStripe({ id: "in_aberta" }), NOW);
    const r = await json(await call("GET", ""));
    expect(r).toMatchObject({ metodo: "cartao", totalMensalCents: 14_800, assinatura: { status: "active", collectionMethod: "charge_automatically" } });
    expect(r.modulosContratados.map((m: any) => [m.code, m.amountCents])).toEqual([["chamada", 9900], ["captacao", 4900]]);
    expect(r.faturaAberta).toMatchObject({ id: "in_aberta", status: "open", amountDueCents: 9900, hostedInvoiceUrl: expect.stringContaining("https://") });
  });

  it("estados de cobrança: banner de atraso e integração indisponível sem gateway", async () => {
    await assinar(1, ["chamada"]);
    await h.uow.repos.faturas.aplicar(conta().id, null, faturaStripe({ dueDate: new Date(NOW.getTime() - 12 * DIA) }), NOW);
    await h.cobranca.avaliacao.reavaliar(1, { source: "stripe" });
    expect((await json(await call("GET", ""))).banner).toMatchObject({ codigo: "RESTRITA", nivel: "erro" });
    app = montar(null);
    expect((await json(await call("GET", ""))).integracaoDisponivel).toBe(false);
  });

  it("boleto/Pix aparece como metodo boleto_pix; cancelamento agendado vira banner", async () => {
    await assinar(1, ["chamada"], { metodo: "send_invoice" });
    expect((await json(await call("GET", ""))).metodo).toBe("boleto_pix");
    h.store.subs[0].cancelAtPeriodEnd = true;
    await h.cobranca.avaliacao.reavaliar(1, { source: "stripe" });
    expect((await json(await call("GET", ""))).banner.codigo).toBe("CANCELAMENTO_AGENDADO");
  });
});

describe("GET /modulos (catálogo com preço vigente)", () => {
  it("só módulos ativos com preço; marca contratado e disponibilidade; não expõe ids do Stripe", async () => {
    semearModulo(h.store, "analytics", 2900, { ativo: false });
    semearModulo(h.store, "novo", 1000, { stripePriceId: null });
    h.store.modulos.push({ ...h.store.modulos[0], id: 999, code: "sempreco", nome: "Sem preço" });
    await assinar(1, ["chamada"]);
    const r = await json(await call("GET", "/modulos"));
    expect(r.items.map((m: any) => [m.code, m.amountCents, m.contratado, m.disponivel])).toEqual([["chamada", 9900, true, true], ["captacao", 4900, false, true], ["novo", 1000, false, false]]);
    expect(JSON.stringify(r)).not.toMatch(/price_|prod_|stripe/i);
  });

  it("preço contratado (versão antiga) é o exibido, mesmo que o catálogo tenha preço novo", async () => {
    await assinar(1, ["chamada"]);
    const m = h.store.modulos.find((x) => x.code === "chamada")!;
    h.store.precos = h.store.precos.map((p) => (p.moduloId === m.id ? { ...p, isCurrent: false } : p));
    h.store.precos.push({ ...h.store.precos[0], id: 500, amountCents: 12_900, isCurrent: true, stripePriceId: "price_chamada_v2" });
    const r = await json(await call("GET", "/modulos"));
    expect(r.items.find((x: any) => x.code === "chamada")).toMatchObject({ contratado: true, amountCents: 9900 });
  });
});

describe("POST /checkout", () => {
  it("cartão: cria o cliente sob demanda (metadata.empresa_id, idempotente) e devolve a URL do Checkout com um item por módulo", async () => {
    const r = await call("POST", "/checkout", { body: { modulos: ["chamada", "captacao"], metodo: "cartao" }, user: 33 });
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({ url: gw.urlCheckout });
    expect(gw.chamadas("criarCliente")[0].args).toMatchObject({ empresaId: 1, chaveIdempotencia: "cliente-empresa-1" });
    expect(conta().stripeCustomerId).toBe("cus_1");
    expect(gw.chamadas("criarCheckout")[0].args).toMatchObject({
      customerId: "cus_1", empresaId: 1, priceIds: ["price_chamada", "price_captacao"], successUrl: `${BASE}/admin/assinatura?checkout=sucesso`, cancelUrl: `${BASE}/admin/assinatura?checkout=cancelado`,
    });
    expect(h.store.audit.at(-1)).toMatchObject({ empresaId: 1, actorUserId: 33, action: "assinatura.checkout_iniciado", details: { metodo: "cartao", modulos: ["chamada", "captacao"] } });
    await call("POST", "/checkout", { body: { modulos: ["chamada"], metodo: "cartao" } });
    expect(gw.chamadas("criarCliente")).toHaveLength(1); // reaproveita o cliente
  });

  it("trial local futuro vai como trial_end (>= 49 h); trial curto demais para o Checkout não vai", async () => {
    await call("POST", "/checkout", { body: { modulos: ["chamada"], metodo: "cartao" } });
    expect((gw.chamadas("criarCheckout")[0].args as any).trialEnd).toEqual(conta().trialEndsAt);
    h.store.patchConta(1, { trialEndsAt: new Date(NOW.getTime() + 24 * 3_600_000) });
    await call("POST", "/checkout", { body: { modulos: ["chamada"], metodo: "cartao" } });
    expect((gw.chamadas("criarCheckout")[1].args as any).trialEnd).toBeNull();
    h.store.patchConta(1, { trialEndsAt: new Date(NOW.getTime() - DIA) });
    await call("POST", "/checkout", { body: { modulos: ["chamada"], metodo: "cartao" } });
    expect((gw.chamadas("criarCheckout")[2].args as any).trialEnd).toBeNull();
  });

  it("boleto/Pix: exige e-mail de cobrança; cria assinatura por fatura (7 dias), grava local, ativa e devolve o link da fatura", async () => {
    expect((await call("POST", "/checkout", { body: { modulos: ["chamada"], metodo: "boleto_pix" } })).status).toBe(400);
    expect(gw.chamadas("criarAssinaturaPorFatura")).toHaveLength(0);
    h.store.patchConta(1, { trialEndsAt: new Date(NOW.getTime() - DIA) }); // sem trial
    const r = await call("POST", "/checkout", { body: { modulos: ["chamada", "captacao"], metodo: "boleto_pix", email: "financeiro@empresa.com.br" } });
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({ url: gw.urlFatura });
    expect(gw.chamadas("definirEmailCliente")[0].args).toEqual({ customerId: "cus_1", email: "financeiro@empresa.com.br" });
    expect(gw.chamadas("criarAssinaturaPorFatura")[0].args).toMatchObject({ customerId: "cus_1", empresaId: 1, priceIds: ["price_chamada", "price_captacao"], diasParaVencer: 7, trialEnd: null });
    expect((gw.chamadas("criarAssinaturaPorFatura")[0].args as any).chaveIdempotencia).toMatch(/^assinatura-1-[0-9a-f]{12}-2026-12-09$/);
    expect(h.store.subs[0]).toMatchObject({ collectionMethod: "send_invoice", status: "active" });
    expect(h.store.subs[0].itens).toHaveLength(2);
    expect(conta().accessState).toBe("ATIVA");
    expect(conta().factsVerifiedAt).toEqual(NOW);
  });

  it("boleto/Pix durante o trial: trial_end do Stripe = trial local e sem link (a fatura chega por e-mail)", async () => {
    const r = await call("POST", "/checkout", { body: { modulos: ["chamada"], metodo: "boleto_pix", email: "f@e.com" } });
    expect(await json(r)).toEqual({ url: null });
    expect((gw.chamadas("criarAssinaturaPorFatura")[0].args as any).trialEnd).toEqual(conta().trialEndsAt);
    expect(h.store.subs[0].status).toBe("trialing");
  });

  it.each([
    ["módulo inexistente", ["fantasma"], 422, "MODULO_INDISPONIVEL"],
    ["o Núcleo nunca é item (identidade)", ["identidade"], 422, "MODULO_INDISPONIVEL"],
    ["módulo inativo", ["analytics"], 422, "MODULO_INDISPONIVEL"],
    ["módulo sem preço", ["semp"], 422, "MODULO_SEM_PRECO"],
    ["preço ainda não sincronizado no Stripe", ["pend"], 422, "MODULO_NAO_SINCRONIZADO"],
  ])("%s => %i %s", async (_n, modulos, status, code) => {
    semearModulo(h.store, "analytics", 2900, { ativo: false });
    semearModulo(h.store, "pend", 1000, { stripePriceId: null });
    const id = h.store.nextId();
    h.store.modulos.push({ ...h.store.modulos[0], id, code: "semp", nome: "Sem preço" });
    const r = await call("POST", "/checkout", { body: { modulos, metodo: "cartao" } });
    expect(r.status).toBe(status);
    expect(await json(r)).toMatchObject({ code });
    expect(gw.chamadas("criarCheckout")).toHaveLength(0);
  });

  it("empresa isenta => 422; já assinante => 409; sem gateway ou sem URL pública => 503; Stripe fora => 502 sem vazar detalhe", async () => {
    await h.cobranca.avaliacao.garantirConta(1);
    h.store.contas[0] = { ...conta(), exempt: true, accessState: "ISENTA", exemptReason: "legado" };
    const iso = await call("POST", "/checkout", { body: { modulos: ["chamada"], metodo: "cartao" } });
    expect([iso.status, (await json(iso)).code]).toEqual([422, "EMPRESA_ISENTA"]);
    h.store.contas[0] = { ...conta(), exempt: false, accessState: "TRIAL", exemptReason: null };

    gw.falhar("criarCheckout", new GatewayError("card_declined_secret"), true);
    const r502 = await call("POST", "/checkout", { body: { modulos: ["chamada"], metodo: "cartao" } });
    expect(r502.status).toBe(502);
    expect(JSON.stringify(await json(r502))).not.toContain("card_declined_secret");

    await assinar(1, ["chamada"]);
    const dup = await call("POST", "/checkout", { body: { modulos: ["captacao"], metodo: "cartao" } });
    expect([dup.status, (await json(dup)).code]).toEqual([409, "JA_POSSUI_ASSINATURA"]);

    app = montar(null);
    expect((await call("POST", "/checkout", { body: { modulos: ["chamada"], metodo: "cartao" } })).status).toBe(503);
    app = montar(gw, null);
    expect((await call("POST", "/checkout", { body: { modulos: ["chamada"], metodo: "cartao" } })).status).toBe(503);
  });

  it("módulos repetidos/com espaço são unificados", async () => {
    await call("POST", "/checkout", { body: { modulos: ["chamada", " chamada ", "chamada"], metodo: "cartao" } });
    expect((gw.chamadas("criarCheckout")[0].args as any).priceIds).toEqual(["price_chamada"]);
  });
});

describe("POST /portal", () => {
  it("devolve a URL do Portal com retorno na tela de assinatura; cria o cliente sob demanda; isenta => 422; sem integração => 503", async () => {
    const r = await call("POST", "/portal");
    expect(await json(r)).toEqual({ url: gw.urlPortal });
    expect(gw.chamadas("criarPortal")[0].args).toEqual({ customerId: "cus_1", returnUrl: `${BASE}/admin/assinatura` });
    h.store.contas[0] = { ...conta(), exempt: true, accessState: "ISENTA", exemptReason: "legado" };
    expect((await call("POST", "/portal")).status).toBe(422);
    app = montar(null);
    expect((await call("POST", "/portal")).status).toBe(503);
  });

  it("corrida na criação do cliente: vale o primeiro gravado", async () => {
    await h.cobranca.avaliacao.garantirConta(1);
    const original = h.uow.repos.contas.definirStripeCustomer.bind(h.uow.repos.contas);
    // outro processo grava um cliente antes: o definirStripeCustomer deste falha e o serviço relê
    vi.spyOn(Object.getPrototypeOf(h.uow.repos.contas), "definirStripeCustomer").mockImplementationOnce(async () => {
      h.store.patchConta(1, { stripeCustomerId: "cus_vencedor" });
      return false;
    });
    expect(original).toBeTypeOf("function");
    await call("POST", "/portal");
    expect((gw.chamadas("criarPortal")[0].args as any).customerId).toBe("cus_vencedor");
  });
});

describe("PUT /modulos (alterar itens; preview do Stripe)", () => {
  it("?preview=true devolve o preview calculado PELO STRIPE e não altera nada", async () => {
    await assinar(1, ["chamada"]);
    const r = await call("PUT", "/modulos?preview=true", { body: { modulos: ["chamada", "captacao"] } });
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({
      adicionar: ["captacao"], removerNoFimDoPeriodo: [], efetivoEm: "2027-01-01T00:00:00.000Z",
      preview: { currency: "brl", totalCents: 1234, amountDueCents: 1234, dataCobranca: null, linhas: [{ descricao: "Pró-rata", amountCents: 1234, proration: true }] },
    });
    expect(gw.chamadas("preverAlteracao")[0].args).toEqual({ customerId: "cus_1", subscriptionId: "sub_1", adicionar: ["price_captacao"] });
    expect(gw.chamadas("alterarItens")).toHaveLength(0);
    expect(h.store.subs[0].itens).toHaveLength(1);
    expect(h.store.audit.filter((a) => a.action === "assinatura.modulos_alterados")).toHaveLength(0);
  });

  it("preview só de remoções não consulta o Stripe (nada a cobrar agora)", async () => {
    await assinar(1, ["chamada", "captacao"]);
    const r = await json(await call("PUT", "/modulos?preview=true", { body: { modulos: ["chamada"] } }));
    expect(r).toMatchObject({ adicionar: [], removerNoFimDoPeriodo: ["captacao"], preview: null });
    expect(gw.chamadas("preverAlteracao")).toHaveLength(0);
  });

  it("adicionar: Stripe cobra o pró-rata agora; o item aparece na hora (entitlements) e a ação é auditada", async () => {
    await assinar(1, ["chamada"]);
    const r = await call("PUT", "/modulos", { body: { modulos: ["chamada", "captacao"] }, user: 12 });
    expect(r.status).toBe(200);
    expect(gw.chamadas("alterarItens")[0].args).toMatchObject({ subscriptionId: "sub_1", adicionar: ["price_captacao"], noFimDoPeriodo: ["price_chamada", "price_captacao"] });
    expect(h.store.subs[0].itens.map((i) => i.stripePriceId).sort()).toEqual(["price_captacao", "price_chamada"]);
    expect(h.store.audit.at(-1)).toMatchObject({ empresaId: 1, actorUserId: 12, action: "assinatura.modulos_alterados", details: { adicionados: ["captacao"], removidosNoFimDoPeriodo: [] } });
    expect(h.store.locks).toContain(1);
    const ent = await h.cobranca.entitlements.forEmpresa(1);
    expect(ent).toMatchObject({ all: false });
    expect([...(ent as any).keys].sort()).toEqual(expect.arrayContaining(["app.acessar", "captacao.atendimento"]));
  });

  it("remover: continua contratado até o fim do período (pending_removal_at = fim do período); nada é cobrado nem estornado", async () => {
    await assinar(1, ["chamada", "captacao"]);
    const r = await json(await call("PUT", "/modulos", { body: { modulos: ["chamada"] } }));
    expect(r).toMatchObject({ adicionar: [], removerNoFimDoPeriodo: ["captacao"], efetivoEm: "2027-01-01T00:00:00.000Z" });
    expect(gw.chamadas("alterarItens")[0].args).toMatchObject({ adicionar: [], noFimDoPeriodo: ["price_chamada"] });
    const itens = h.store.subs[0].itens;
    expect(itens).toHaveLength(2);
    expect(itens.find((i) => i.stripePriceId === "price_captacao")!.pendingRemovalAt).toEqual(new Date("2027-01-01T00:00:00Z"));
    expect(itens.find((i) => i.stripePriceId === "price_chamada")!.pendingRemovalAt).toBeNull();
    const estado = await json(await call("GET", ""));
    expect(estado.modulosContratados.find((m: any) => m.code === "captacao").pendingRemovalAt).toBe("2027-01-01T00:00:00.000Z");
    expect((await json(await call("GET", "/modulos"))).items.find((m: any) => m.code === "captacao")).toMatchObject({ contratado: true, pendingRemovalAt: "2027-01-01T00:00:00.000Z" });
  });

  it("voltar atrás: pedir de novo o módulo marcado para sair cancela a remoção", async () => {
    await assinar(1, ["chamada", "captacao"]);
    await call("PUT", "/modulos", { body: { modulos: ["chamada"] } });
    await call("PUT", "/modulos", { body: { modulos: ["chamada", "captacao"] } });
    expect(gw.chamadas("alterarItens")[1].args).toMatchObject({ adicionar: [], noFimDoPeriodo: ["price_chamada", "price_captacao"] });
    expect(h.store.subs[0].itens.every((i) => i.pendingRemovalAt === null)).toBe(true);
  });

  it("quem já é contratado mantém a VERSÃO de preço contratada (só o módulo novo entra pelo preço vigente)", async () => {
    await assinar(1, ["chamada"]);
    const m = h.store.modulos.find((x) => x.code === "chamada")!;
    h.store.precos = h.store.precos.map((p) => (p.moduloId === m.id ? { ...p, isCurrent: false } : p));
    h.store.precos.push({ ...h.store.precos[0], id: 500, amountCents: 12_900, isCurrent: true, stripePriceId: "price_chamada_v2" });
    await call("PUT", "/modulos", { body: { modulos: ["chamada", "captacao"] } });
    expect(gw.chamadas("alterarItens")[0].args).toMatchObject({ noFimDoPeriodo: ["price_chamada", "price_captacao"] });
  });

  it("sem mudança nenhuma não chama o Stripe; sem assinatura vigente => 409; módulo inválido => 422; vazio => 400; Stripe fora => 502; sem gateway => 503", async () => {
    expect((await call("PUT", "/modulos", { body: { modulos: ["chamada"] } })).status).toBe(409);
    await assinar(1, ["chamada"]);
    expect(await json(await call("PUT", "/modulos", { body: { modulos: ["chamada"] } }))).toMatchObject({ adicionar: [], removerNoFimDoPeriodo: [], preview: null });
    expect(gw.chamadas("alterarItens")).toHaveLength(0);
    expect((await call("PUT", "/modulos", { body: { modulos: ["fantasma"] } })).status).toBe(422);
    expect((await call("PUT", "/modulos", { body: { modulos: [] } })).status).toBe(400);
    gw.falhar("alterarItens", new GatewayError("x"), true);
    expect((await call("PUT", "/modulos", { body: { modulos: ["chamada", "captacao"] } })).status).toBe(502);
    expect(h.store.subs[0].itens).toHaveLength(1);
    app = montar(null);
    expect((await call("PUT", "/modulos", { body: { modulos: ["chamada"] } })).status).toBe(503);
  });

  it("assinatura cancelada não é vigente => 409", async () => {
    await assinar(1, ["chamada"]);
    h.store.subs[0].status = "canceled";
    expect((await call("PUT", "/modulos", { body: { modulos: ["chamada", "captacao"] } })).status).toBe(409);
    expect((await json(await call("GET", "/modulos"))).items.find((m: any) => m.code === "chamada").contratado).toBe(false);
  });
});
