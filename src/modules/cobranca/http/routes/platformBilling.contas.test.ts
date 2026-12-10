import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { errorHandler } from "../../../../platform/http/errorHandler.ts";
import { createCobrancaHarness, type CobrancaHarness } from "../../../../test/cobrancaFakes.ts";

vi.mock("../../../../platform/auth/authMiddleware.ts", async () => ({ default: (await import("../../../../test/fakeAuth.ts")).fakeAuthMiddleware }));

let h: CobrancaHarness;
let app: Hono;

beforeEach(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  h = createCobrancaHarness();
  app = new Hono();
  app.route("/api/platform/billing", h.cobranca.routers.platform);
  app.onError(errorHandler);
  await h.cobranca.services.contas.aoCriarEmpresa(5);
  await h.cobranca.services.contas.aoCriarEmpresa(6);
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
  ["GET", "/empresas"], ["GET", "/empresas/5"], ["PUT", "/empresas/5/isencao"], ["PUT", "/empresas/5/trial"], ["POST", "/empresas/5/reavaliar"],
  ["GET", "/empresas/5/regua"], ["PUT", "/empresas/5/regua"], ["DELETE", "/empresas/5/regua"],
];

describe("RBAC das rotas por empresa", () => {
  it("sem plataforma.cobranca.gerir => 403 em todas (inclusive admin de empresa com tudo)", async () => {
    for (const [m, p] of ROTAS) {
      expect((await call(m, p, { perms: "", body: {} })).status, `sem perms ${m} ${p}`).toBe(403);
      expect((await call(m, p, { perms: "assinatura.gerir,assinatura.ler", body: {} })).status, `empresa ${m} ${p}`).toBe(403);
      expect((await call(m, p, { body: {} })).status, `admin completo ${m} ${p}`).toBe(403);
    }
  });
});

describe("GET /empresas e /empresas/:id", () => {
  it("lista o estado por empresa com filtros; detalhe traz régua efetiva e override", async () => {
    const todas = await json(await ok("GET", "/empresas"));
    expect(todas.items.map((i: any) => [i.empresaId, i.accessState])).toEqual([[5, "TRIAL"], [6, "TRIAL"]]);
    expect(todas.items[0]).toMatchObject({ exempt: false, empresaSlug: "e5", entitlementsVersion: expect.any(Number) });
    expect((await json(await ok("GET", "/empresas?busca=e6"))).items).toHaveLength(1);
    expect((await json(await ok("GET", "/empresas?estado=AVISO"))).items).toHaveLength(0);
    expect((await json(await ok("GET", "/empresas?isenta=false"))).items).toHaveLength(2);
    expect((await ok("GET", "/empresas?estado=XPTO")).status).toBe(400);
    const det = await json(await ok("GET", "/empresas/5"));
    expect(det).toMatchObject({ empresaId: 5, accessState: "TRIAL", reguaOverride: null, reguaEfetiva: { diasRestrita: 10 } });
    expect((await ok("GET", "/empresas/99")).status).toBe(404);
    expect((await ok("GET", "/empresas/abc")).status).toBe(400);
  });
});

describe("isenção, trial e reavaliação", () => {
  it("PUT isencao: motivo obrigatório (400), concede, audita; estado extra inválido 400", async () => {
    expect((await ok("PUT", "/empresas/5/isencao", { exempt: true })).status).toBe(400);
    expect((await ok("PUT", "/empresas/5/isencao", { exempt: true, motivo: "parceria", extra: 1 })).status).toBe(400);
    const r = await ok("PUT", "/empresas/5/isencao", { exempt: true, motivo: "parceria" }, 8);
    expect(r.status).toBe(200);
    expect(await json(r)).toMatchObject({ accessState: "ISENTA", estadoAnterior: "TRIAL" });
    expect(h.store.audit.at(-1)).toMatchObject({ actorUserId: 8, action: "conta.isencao_definida", empresaId: 5 });
    expect((await ok("PUT", "/empresas/99/isencao", { exempt: true, motivo: "inexistente" })).status).toBe(404);
  });

  it("PUT trial: data ISO obrigatória; vencido piora o estado", async () => {
    expect((await ok("PUT", "/empresas/5/trial", { trialEndsAt: "ontem", motivo: "x1x" })).status).toBe(400);
    const r = await ok("PUT", "/empresas/5/trial", { trialEndsAt: "2026-10-01T00:00:00Z", motivo: "encerrar teste" });
    expect(r.status).toBe(200);
    expect(await json(r)).toMatchObject({ accessState: "CORTADA" });
  });

  it("POST reavaliar devolve o estado, se mudou e os dias de atraso", async () => {
    const r = await json(await ok("POST", "/empresas/5/reavaliar"));
    expect(r).toMatchObject({ accessState: "TRIAL", mudou: false, diasDeAtraso: null });
  });
});

describe("override da régua por empresa", () => {
  it("PUT define, GET lê, DELETE remove (204); validações 422/400/404", async () => {
    const put = await ok("PUT", "/empresas/5/regua", { diasRestrita: 5, motivo: "cliente especial" });
    expect(put.status).toBe(200);
    expect(await json(put)).toMatchObject({ override: { diasRestrita: 5 }, efetiva: { diasRestrita: 5, diasSuspensa: 30 } });
    expect(await json(await ok("GET", "/empresas/5/regua"))).toEqual({ override: { diasRestrita: 5 } });
    expect((await ok("PUT", "/empresas/5/regua", { diasRestrita: 45, motivo: "ordem errada" })).status).toBe(422);
    expect((await ok("PUT", "/empresas/5/regua", { diasRestrita: 5 })).status).toBe(400);
    expect((await ok("PUT", "/empresas/5/regua", { diasInexistente: 5, motivo: "campo estranho" })).status).toBe(400);
    expect((await ok("PUT", "/empresas/99/regua", { diasRestrita: 5, motivo: "sem conta" })).status).toBe(404);
    expect((await ok("DELETE", "/empresas/5/regua", {})).status).toBe(400);
    expect((await ok("DELETE", "/empresas/5/regua", { motivo: "fim do acordo" })).status).toBe(204);
    expect((await ok("DELETE", "/empresas/5/regua", { motivo: "de novo" })).status).toBe(404);
  });
});
