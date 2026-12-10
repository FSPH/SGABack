import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { errorHandler } from "../../../../platform/http/errorHandler.ts";
import { createCobrancaHarness, type CobrancaHarness } from "../../../../test/cobrancaFakes.ts";

vi.mock("../../../../platform/auth/authMiddleware.ts", async () => ({ default: (await import("../../../../test/fakeAuth.ts")).fakeAuthMiddleware }));

let h: CobrancaHarness;
let app: Hono;

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  h = createCobrancaHarness();
  app = new Hono();
  app.route("/api/platform/billing", h.cobranca.routers.platform);
  app.onError(errorHandler);
});

const SUPER = "plataforma.cobranca.gerir";
const call = (method: string, path: string, opts: { perms?: string; body?: unknown; user?: number } = {}) =>
  app.request(`/api/platform/billing${path}`, {
    method,
    headers: { "content-type": "application/json", "x-user": JSON.stringify({ id: opts.user ?? 1 }), ...(opts.perms !== undefined ? { "x-perms": opts.perms } : {}) },
    body: opts.body === undefined || method === "GET" ? undefined : JSON.stringify(opts.body),
  });
const ok = (method: string, path: string, body?: unknown, user = 1) => call(method, path, { perms: SUPER, body, user });
const json = async (r: Response) => (await r.json()) as any;

const ROTAS: Array<[string, string]> = [
  ["GET", "/modulos"], ["POST", "/modulos"], ["PUT", "/modulos/1"], ["GET", "/modulos/1/precos"], ["POST", "/modulos/1/precos"], ["GET", "/regua"], ["PUT", "/regua"],
];

describe("RBAC de /api/platform/billing/*", () => {
  it("sem plataforma.cobranca.gerir => 403 em todas (mesmo com todas as permissões de negócio e assinatura.gerir)", async () => {
    for (const [m, p] of ROTAS) {
      expect((await call(m, p, { perms: "", body: {} })).status, `sem perms ${m} ${p}`).toBe(403);
      expect((await call(m, p, { perms: "assinatura.gerir,assinatura.ler,usuarios.gerir,plataforma.empresas.gerir", body: {} })).status, `empresa ${m} ${p}`).toBe(403);
      expect((await call(m, p, { body: {} })).status, `admin completo ${m} ${p}`).toBe(403); // default do fakeAuth = todo o catálogo de negócio
    }
  });

  it("com a permissão passa o guard (nunca 401/403)", async () => {
    for (const [m, p] of ROTAS) expect([401, 403], `${m} ${p}`).not.toContain((await ok(m, p, {})).status);
  });
});

describe("módulos", () => {
  it("POST cria (201), GET lista com preço atual, PUT atualiza", async () => {
    const r = await ok("POST", "/modulos", { code: "analytics", nome: "Analytics", permissionModules: ["analytics.ler"], ordem: 2 }, 42);
    expect(r.status).toBe(201);
    const criado = await json(r);
    expect(criado).toMatchObject({ code: "analytics", nome: "Analytics", ativo: true, ordem: 2, permissionModules: ["analytics.ler"], precoAtual: null });
    expect(typeof criado.createdAt).toBe("string");
    expect(h.store.audit[0]).toMatchObject({ actorUserId: 42, action: "modulo.criado" });

    const put = await ok("PUT", `/modulos/${criado.id}`, { nome: "Analytics Pro", ativo: false });
    expect(put.status).toBe(200);
    expect(await json(put)).toMatchObject({ nome: "Analytics Pro", ativo: false });

    const lista = await json(await ok("GET", "/modulos"));
    expect(lista.items).toHaveLength(1);
    expect(lista.items[0].nome).toBe("Analytics Pro");
  });

  it("erros: zod 400 (corpo inválido, code no PUT), regra 422, conflito 409, inexistente 404, id inválido 400", async () => {
    expect((await ok("POST", "/modulos", { nome: "Sem code" })).status).toBe(400);
    expect((await call("POST", "/modulos", { perms: SUPER })).status).toBe(400); // sem corpo
    expect((await ok("POST", "/modulos", { code: "identidade", nome: "Núcleo" })).status).toBe(422);
    expect((await ok("POST", "/modulos", { code: "x1", nome: "Chaves ruins", permissionModules: ["usuarios.ler"] })).status).toBe(422);
    const m = await json(await ok("POST", "/modulos", { code: "chamada", nome: "Chamada" }));
    const dup = await ok("POST", "/modulos", { code: "chamada", nome: "Outra" });
    expect(dup.status).toBe(409);
    expect(await json(dup)).toMatchObject({ code: "MODULO_CODE_IN_USE" });
    expect((await ok("PUT", `/modulos/${m.id}`, { code: "novo" })).status).toBe(400); // code imutável (strict)
    expect((await ok("PUT", `/modulos/${m.id}`, {})).status).toBe(400);
    expect((await ok("PUT", "/modulos/999", { nome: "Nada aqui" })).status).toBe(404);
    expect((await ok("PUT", "/modulos/abc", { nome: "Nada aqui" })).status).toBe(400);
    expect((await ok("GET", "/modulos/0/precos")).status).toBe(400);
  });
});

describe("preços", () => {
  it("POST cria versões (201) e GET devolve o histórico com a corrente primeiro", async () => {
    const m = await json(await ok("POST", "/modulos", { code: "chamada", nome: "Chamada" }));
    const v1 = await ok("POST", `/modulos/${m.id}/precos`, { amountCents: 9900, motivo: "lançamento" }, 5);
    expect(v1.status).toBe(201);
    expect(await json(v1)).toMatchObject({ amountCents: 9900, currency: "brl", interval: "month", isCurrent: true, createdBy: 5, moduloId: m.id });
    await ok("POST", `/modulos/${m.id}/precos`, { amountCents: 12900, motivo: "reajuste" });
    const hist = await json(await ok("GET", `/modulos/${m.id}/precos`));
    expect(hist.items.map((p: any) => [p.amountCents, p.isCurrent])).toEqual([[12900, true], [9900, false]]);
    expect((await json(await ok("GET", "/modulos"))).items[0].precoAtual.amountCents).toBe(12900);
  });

  it("erros: igual ao atual 409, sem motivo 400, centavos não inteiros/<=0 400, módulo inexistente 404", async () => {
    const m = await json(await ok("POST", "/modulos", { code: "chamada", nome: "Chamada" }));
    await ok("POST", `/modulos/${m.id}/precos`, { amountCents: 9900, motivo: "lançamento" });
    expect((await ok("POST", `/modulos/${m.id}/precos`, { amountCents: 9900, motivo: "repetido" })).status).toBe(409);
    expect((await ok("POST", `/modulos/${m.id}/precos`, { amountCents: 100 })).status).toBe(400);
    expect((await ok("POST", `/modulos/${m.id}/precos`, { amountCents: 99.9, motivo: "decimal" })).status).toBe(400);
    expect((await ok("POST", `/modulos/${m.id}/precos`, { amountCents: 0, motivo: "zero" })).status).toBe(400);
    expect((await ok("POST", `/modulos/${m.id}/precos`, { amountCents: "100", motivo: "texto" })).status).toBe(400);
    expect((await ok("POST", "/modulos/77/precos", { amountCents: 100, motivo: "inexistente" })).status).toBe(404);
    expect((await ok("GET", "/modulos/77/precos")).status).toBe(404);
  });
});

describe("régua", () => {
  const corpo = { trialDays: 0, diasAviso: 0, diasRestrita: 7, diasSuspensa: 21, diasCortada: 45, staleHours: 24, motivo: "nova política" };

  it("GET devolve a régua global; PUT atualiza e audita", async () => {
    expect(await json(await ok("GET", "/regua"))).toEqual({ trialDays: 14, diasAviso: 0, diasRestrita: 10, diasSuspensa: 30, diasCortada: 60, staleHours: 48 });
    const put = await ok("PUT", "/regua", corpo, 3);
    expect(put.status).toBe(200);
    expect(await json(put)).toEqual({ trialDays: 0, diasAviso: 0, diasRestrita: 7, diasSuspensa: 21, diasCortada: 45, staleHours: 24 });
    expect(await json(await ok("GET", "/regua"))).toMatchObject({ trialDays: 0, diasRestrita: 7 });
    expect(h.store.audit.at(-1)).toMatchObject({ actorUserId: 3, action: "regua.atualizada", motivo: "nova política" });
  });

  it("erros: ordem inválida 422, campo faltando/não inteiro 400, sem motivo 400", async () => {
    expect((await ok("PUT", "/regua", { ...corpo, diasRestrita: 0 })).status).toBe(422);
    expect((await ok("PUT", "/regua", { ...corpo, staleHours: undefined })).status).toBe(400);
    expect((await ok("PUT", "/regua", { ...corpo, trialDays: 1.5 })).status).toBe(400);
    expect((await ok("PUT", "/regua", { ...corpo, motivo: undefined })).status).toBe(400);
  });
});

it("corpo acima do limite => 413", async () => {
  const r = await ok("POST", "/modulos", { code: "x1", nome: "Nome", descricao: "d".repeat(40_000) });
  expect(r.status).toBe(413);
});

describe("sincronização com o Stripe e reconciliação (super-admin)", () => {
  it("exigem plataforma.cobranca.gerir (403 sem ela, mesmo com assinatura.gerir)", async () => {
    for (const [m, p] of [["POST", "/modulos/1/sincronizar"], ["POST", "/empresas/1/reconciliar"]]) {
      expect((await call(m, p, { perms: "assinatura.gerir,assinatura.ler" })).status, `${m} ${p}`).toBe(403);
      expect((await call(m, p, { perms: "" })).status, `${m} ${p}`).toBe(403);
    }
    expect((await ok("POST", "/modulos/abc/sincronizar")).status).toBe(400);
    expect((await ok("POST", "/empresas/0/reconciliar")).status).toBe(400);
  });

  it("sem integração (gateway nulo) => 503 nas duas", async () => {
    expect((await ok("POST", "/modulos/1/sincronizar")).status).toBe(503);
    expect((await ok("POST", "/empresas/1/reconciliar")).status).toBe(503);
  });
});
