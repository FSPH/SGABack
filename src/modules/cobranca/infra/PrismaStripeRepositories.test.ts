import { describe, expect, it, vi } from "vitest";
import { eventoDeAssinatura, assinaturaStripe, faturaStripe } from "../../../test/stripeFixtures.ts";
import { PrismaAssinaturaRepository } from "./PrismaAssinaturaRepository.ts";
import { PrismaCatalogoRepository } from "./PrismaCatalogoRepository.ts";
import { PrismaContaRepository } from "./PrismaContaRepository.ts";
import { PrismaFaturaRepository } from "./PrismaFaturaRepository.ts";
import { PrismaStripeEventoRepository } from "./PrismaStripeEventoRepository.ts";

// Garantias sem banco: guarda monotônica (stripe_updated_at), tenant/conta explícitos, idempotência (P2002) e o SQL do lock. O comportamento contra o
// Postgres (UNIQUEs, CHECKs, advisory lock) fica para o teste em banco descartável.
const T = (iso: string) => new Date(iso);
const p2002 = Object.assign(new Error("unique"), { code: "P2002" });
const delegate = () => ({ findMany: vi.fn(async () => []), findUnique: vi.fn(async () => null), create: vi.fn(async (a: any) => ({ id: 1, ...a.data })), update: vi.fn(async (a: any) => ({ id: 1, ...a.data })), updateMany: vi.fn(async () => ({ count: 1 })), deleteMany: vi.fn(async () => ({ count: 0 })), upsert: vi.fn(async () => ({})) });
const fakeDb = (): any => ({
  billingSubscription: delegate(), billingSubscriptionItem: delegate(), billingInvoice: delegate(), billingStripeEvent: delegate(), billingConta: delegate(), billingModule: delegate(),
  billingModulePrice: delegate(), $executeRaw: vi.fn(async () => 1),
});

const itens = [{ moduloId: 3, precoId: 8, stripeItemId: "si_1", stripePriceId: "price_a", quantity: 1 }];

describe("PrismaAssinaturaRepository.aplicar", () => {
  it("cria (primeira vez) com stripe_updated_at = at, e substitui itens: apaga os que saíram e faz upsert por (assinatura, módulo)", async () => {
    const db = fakeDb();
    const repo = new PrismaAssinaturaRepository(db);
    expect(await repo.aplicar(5, assinaturaStripe(), itens, T("2026-12-09T12:00:00Z"))).toBe(true);
    expect(db.billingSubscription.create.mock.calls[0][0].data).toMatchObject({
      contaId: 5, stripeSubscriptionId: "sub_1", status: "active", collectionMethod: "charge_automatically", stripeUpdatedAt: T("2026-12-09T12:00:00Z"),
    });
    expect(db.billingSubscriptionItem.deleteMany.mock.calls[0][0]).toEqual({ where: { subscriptionId: 1, moduleId: { notIn: [3] } } });
    expect(db.billingSubscriptionItem.upsert.mock.calls[0][0]).toMatchObject({
      where: { subscriptionId_moduleId: { subscriptionId: 1, moduleId: 3 } },
      update: { priceId: 8, stripeSubscriptionItemId: "si_1", stripePriceId: "price_a", quantity: 1 },
      create: { subscriptionId: 1, moduleId: 3, priceId: 8 },
    });
    expect(db.billingSubscriptionItem.upsert.mock.calls[0][0].update).not.toHaveProperty("pendingRemovalAt"); // preserva a marca de remoção
  });

  it("GUARDA MONOTÔNICA: leitura mais antiga que a gravada é descartada (false) sem escrever; igual ou mais nova aplica", async () => {
    const db = fakeDb();
    const repo = new PrismaAssinaturaRepository(db);
    db.billingSubscription.findUnique.mockResolvedValue({ id: 9, contaId: 5, stripeUpdatedAt: T("2026-12-09T12:00:00Z") });
    expect(await repo.aplicar(5, assinaturaStripe(), itens, T("2026-12-09T11:59:59Z"))).toBe(false);
    expect(db.billingSubscription.update).not.toHaveBeenCalled();
    expect(db.billingSubscriptionItem.deleteMany).not.toHaveBeenCalled();
    expect(await aplicarEm(repo, T("2026-12-09T12:00:00Z"))).toBe(true);
    expect(await aplicarEm(repo, T("2026-12-09T12:00:01Z"))).toBe(true);
    expect(db.billingSubscription.update).toHaveBeenCalledTimes(2);
    expect(db.billingSubscription.update.mock.calls[0][0].where).toEqual({ id: 9 });
  });

  it("assinatura de OUTRA conta nunca é sobrescrita (isolamento)", async () => {
    const db = fakeDb();
    db.billingSubscription.findUnique.mockResolvedValue({ id: 9, contaId: 77, stripeUpdatedAt: null });
    await expect(new PrismaAssinaturaRepository(db).aplicar(5, assinaturaStripe(), itens, new Date())).rejects.toThrow(/outra conta/);
    expect(db.billingSubscription.update).not.toHaveBeenCalled();
  });

  it("remoções pendentes: limpa tudo e marca só os módulos dados; sem data limpa apenas", async () => {
    const db = fakeDb();
    const repo = new PrismaAssinaturaRepository(db);
    const fim = T("2027-01-01T00:00:00Z");
    await repo.definirRemocoesPendentes(4, [3, 4], fim);
    expect(db.billingSubscriptionItem.updateMany.mock.calls.map((c: any) => c[0])).toEqual([
      { where: { subscriptionId: 4 }, data: { pendingRemovalAt: null } },
      { where: { subscriptionId: 4, moduleId: { in: [3, 4] } }, data: { pendingRemovalAt: fim } },
    ]);
    db.billingSubscriptionItem.updateMany.mockClear();
    await repo.definirRemocoesPendentes(4, [], fim);
    await repo.definirRemocoesPendentes(4, [3], null);
    expect(db.billingSubscriptionItem.updateMany).toHaveBeenCalledTimes(2);
  });

  it("leituras: vigente tem precedência sobre a mais recente; ids por id do Stripe", async () => {
    const db = fakeDb();
    const row = (id: number, status: string) => ({
      id, stripeSubscriptionId: `sub_${id}`, status, collectionMethod: "charge_automatically", currentPeriodStart: null, currentPeriodEnd: T("2027-01-01T00:00:00Z"), trialEnd: null,
      cancelAtPeriodEnd: false, canceledAt: null, stripeUpdatedAt: null,
      items: [{ moduleId: 3, priceId: 8, stripeSubscriptionItemId: "si_1", stripePriceId: "price_a", quantity: 1, pendingRemovalAt: null, module: { code: "chamada", nome: "Chamada" }, price: { amountCents: 9900 } }],
    });
    db.billingSubscription.findMany.mockResolvedValueOnce([row(3, "canceled"), row(2, "active")]);
    const repo = new PrismaAssinaturaRepository(db);
    expect(await repo.atual(5)).toMatchObject({ id: 2, status: "active", itens: [{ moduloCode: "chamada", amountCents: 9900, precoId: 8 }] });
    expect(db.billingSubscription.findMany.mock.calls[0][0]).toMatchObject({ where: { contaId: 5 } });
    db.billingSubscription.findMany.mockResolvedValueOnce([row(3, "canceled")]);
    expect((await repo.atual(5))?.id).toBe(3);
    expect(await repo.atual(6)).toBeNull();
    db.billingSubscription.findUnique.mockResolvedValueOnce({ id: 2 });
    expect(await repo.idPorStripeId("sub_2")).toBe(2);
    expect(await repo.idPorStripeId("sub_x")).toBeNull();
    expect(await repo.porStripeId("sub_x")).toBeNull();
    db.billingSubscription.findUnique.mockResolvedValueOnce(row(2, "active"));
    expect((await repo.porStripeId("sub_2"))?.stripeSubscriptionId).toBe("sub_2");
  });
});

const aplicarEm = (repo: PrismaAssinaturaRepository, at: Date) => repo.aplicar(5, assinaturaStripe(), itens, at);

describe("PrismaFaturaRepository.aplicar", () => {
  it("grava centavos exatamente como vieram, com a assinatura local e stripe_updated_at", async () => {
    const db = fakeDb();
    const repo = new PrismaFaturaRepository(db);
    const f = faturaStripe({ amountDueCents: 12_345, amountPaidCents: 0 });
    expect(await repo.aplicar(5, 2, f, T("2026-12-09T12:00:00Z"))).toBe(true);
    expect(db.billingInvoice.create.mock.calls[0][0].data).toMatchObject({
      contaId: 5, subscriptionId: 2, stripeInvoiceId: "in_1", status: "open", amountDueCents: 12_345, amountPaidCents: 0, currency: "brl", dueDate: f.dueDate, stripeUpdatedAt: T("2026-12-09T12:00:00Z"),
    });
  });

  it("guarda monotônica e isolamento por conta", async () => {
    const db = fakeDb();
    const repo = new PrismaFaturaRepository(db);
    db.billingInvoice.findUnique.mockResolvedValue({ id: 3, contaId: 5, stripeUpdatedAt: T("2026-12-09T12:00:00Z") });
    expect(await repo.aplicar(5, null, faturaStripe(), T("2026-12-09T11:00:00Z"))).toBe(false);
    expect(db.billingInvoice.update).not.toHaveBeenCalled();
    expect(await repo.aplicar(5, null, faturaStripe({ status: "paid" }), T("2026-12-09T13:00:00Z"))).toBe(true);
    expect(db.billingInvoice.update.mock.calls[0][0]).toMatchObject({ where: { id: 3 }, data: { status: "paid" } });
    db.billingInvoice.findUnique.mockResolvedValue({ id: 3, contaId: 77, stripeUpdatedAt: null });
    await expect(repo.aplicar(5, null, faturaStripe(), new Date())).rejects.toThrow(/outra conta/);
  });

  it("listar (sem rascunhos, por conta), abertas e porStripeId", async () => {
    const db = fakeDb();
    const repo = new PrismaFaturaRepository(db);
    const row = { stripeInvoiceId: "in_1", status: "open", amountDueCents: 9900, amountPaidCents: 0, currency: "brl", dueDate: null, paidAt: null, periodStart: null, periodEnd: null, hostedInvoiceUrl: null };
    db.billingInvoice.findMany.mockResolvedValue([row]);
    expect(await repo.listar(5, 24)).toEqual([{ ...row }]);
    expect(db.billingInvoice.findMany.mock.calls[0][0]).toMatchObject({ where: { contaId: 5, status: { not: "draft" } }, take: 24 });
    await repo.abertas(5);
    expect(db.billingInvoice.findMany.mock.calls[1][0]).toMatchObject({ where: { contaId: 5, status: "open" } });
    expect(await repo.porStripeId("in_x")).toBeNull();
    db.billingInvoice.findUnique.mockResolvedValueOnce(row);
    expect((await repo.porStripeId("in_1"))?.stripeInvoiceId).toBe("in_1");
  });
});

describe("PrismaStripeEventoRepository", () => {
  const evento = eventoDeAssinatura("customer.subscription.updated", assinaturaStripe(), { id: "evt_1" });

  it("registrar: INSERT com payload minimizado e status; PROCESSED/IGNORED... IGNORED já nasce com processed_at", async () => {
    const db = fakeDb();
    const repo = new PrismaStripeEventoRepository(db);
    expect(await repo.registrar(evento, "RECEIVED")).toEqual({ criado: true, status: "RECEIVED" });
    expect(db.billingStripeEvent.create.mock.calls[0][0].data).toMatchObject({ stripeEventId: "evt_1", type: "customer.subscription.updated", status: "RECEIVED", processedAt: null, lastError: null, livemode: false });
    expect(JSON.stringify(db.billingStripeEvent.create.mock.calls[0][0].data.payload)).not.toMatch(/email/i);
    await repo.registrar(evento, "IGNORED", "livemode_divergente");
    expect(db.billingStripeEvent.create.mock.calls[1][0].data).toMatchObject({ status: "IGNORED", lastError: "livemode_divergente", processedAt: expect.any(Date) });
  });

  it("registrar: UNIQUE (P2002) devolve o registro existente (criado = false); outros erros propagam", async () => {
    const db = fakeDb();
    const repo = new PrismaStripeEventoRepository(db);
    db.billingStripeEvent.create.mockRejectedValueOnce(p2002);
    db.billingStripeEvent.findUnique.mockResolvedValueOnce({ status: "PROCESSED" });
    expect(await repo.registrar(evento, "RECEIVED")).toEqual({ criado: false, status: "PROCESSED" });
    db.billingStripeEvent.create.mockRejectedValueOnce(p2002);
    expect(await repo.registrar(evento, "RECEIVED")).toEqual({ criado: false, status: "RECEIVED" });
    db.billingStripeEvent.create.mockRejectedValueOnce(new Error("boom"));
    await expect(repo.registrar(evento, "RECEIVED")).rejects.toThrow("boom");
  });

  it("tentativa, marcação e eventos falhos", async () => {
    const db = fakeDb();
    const repo = new PrismaStripeEventoRepository(db);
    const at = T("2026-12-09T12:00:00Z");
    await repo.iniciarTentativa("evt_1");
    expect(db.billingStripeEvent.update.mock.calls[0][0]).toEqual({ where: { stripeEventId: "evt_1" }, data: { attempts: { increment: 1 } } });
    await repo.marcar("evt_1", "PROCESSED", null, at);
    await repo.marcar("evt_1", "IGNORED", null, at);
    await repo.marcar("evt_1", "FAILED", "Error", at);
    expect(db.billingStripeEvent.update.mock.calls.slice(1).map((c: any) => c[0].data)).toEqual([
      { status: "PROCESSED", processedAt: at, lastError: null }, { status: "IGNORED", processedAt: at, lastError: null }, { status: "FAILED", processedAt: null, lastError: "Error" },
    ]);
    db.billingStripeEvent.findMany.mockResolvedValueOnce([{ stripeEventId: "evt_f", payload: { a: 1 } }]);
    expect(await repo.listarFalhos(10)).toEqual([{ stripeEventId: "evt_f", payload: { a: 1 } }]);
    expect(db.billingStripeEvent.findMany.mock.calls[0][0]).toMatchObject({ where: { status: "FAILED" }, take: 10 });
  });
});

describe("PrismaContaRepository (Stripe)", () => {
  const row = { id: 5, empresaId: 1, exempt: false, exemptReason: null, trialEndsAt: null, accessState: "TRIAL", accessStateSince: new Date(), nextReviewAt: null, factsVerifiedAt: null, entitlementsVersion: 0, stripeCustomerId: "cus_1", livemode: false, createdAt: new Date() };

  it("busca por customer; grava customer só se ainda não há (corrida); fatos verificados; lock por empresa com namespace fixo", async () => {
    const db = fakeDb();
    const repo = new PrismaContaRepository(db);
    expect(await repo.findByStripeCustomerId("cus_x")).toBeNull();
    db.billingConta.findUnique.mockResolvedValueOnce(row);
    expect(await repo.findByStripeCustomerId("cus_1")).toMatchObject({ empresaId: 1, stripeCustomerId: "cus_1", livemode: false });
    expect(db.billingConta.findUnique.mock.calls[1][0]).toEqual({ where: { stripeCustomerId: "cus_1" } });
    expect(await repo.definirStripeCustomer(5, "cus_1", true)).toBe(true);
    expect(db.billingConta.updateMany.mock.calls[0][0]).toEqual({ where: { id: 5, stripeCustomerId: null }, data: { stripeCustomerId: "cus_1", livemode: true } });
    db.billingConta.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await repo.definirStripeCustomer(5, "cus_2", true)).toBe(false);
    const at = new Date();
    await repo.marcarFatosVerificados(5, at);
    expect(db.billingConta.update.mock.calls[0][0]).toEqual({ where: { id: 5 }, data: { factsVerifiedAt: at } });
    await repo.travarEmpresa(42);
    const [strings, ...values] = db.$executeRaw.mock.calls[0];
    expect(strings.join("?")).toMatch(/pg_advisory_xact_lock\(7301, \?\)/);
    expect(values).toEqual([42]);
  });
});

describe("PrismaCatalogoRepository (Stripe)", () => {
  it("grava o resultado da sincronização (id limpa o erro; erro guarda só o código) e resolve preços por id do Stripe", async () => {
    const db = fakeDb();
    const repo = new PrismaCatalogoRepository(db);
    await repo.definirStripeProduct(1, { productId: "prod_1" });
    await repo.definirStripeProduct(1, { erro: "api_connection" });
    await repo.definirStripePrice(2, { priceId: "price_1" });
    await repo.definirStripePrice(2, { erro: "rate_limit" });
    expect(db.billingModule.update.mock.calls.map((c: any) => c[0])).toEqual([
      { where: { id: 1 }, data: { stripeProductId: "prod_1", stripeSyncError: null } }, { where: { id: 1 }, data: { stripeSyncError: "api_connection" } },
    ]);
    expect(db.billingModulePrice.update.mock.calls.map((c: any) => c[0])).toEqual([
      { where: { id: 2 }, data: { stripePriceId: "price_1", stripeSyncError: null } }, { where: { id: 2 }, data: { stripeSyncError: "rate_limit" } },
    ]);
    expect(await repo.findPrecosPorStripeIds([])).toEqual([]);
    expect(db.billingModulePrice.findMany).not.toHaveBeenCalled();
    db.billingModulePrice.findMany.mockResolvedValueOnce([{ id: 8, moduleId: 3, stripePriceId: "price_a" }]);
    expect(await repo.findPrecosPorStripeIds(["price_a"])).toEqual([{ precoId: 8, moduloId: 3, stripePriceId: "price_a" }]);
  });
});
