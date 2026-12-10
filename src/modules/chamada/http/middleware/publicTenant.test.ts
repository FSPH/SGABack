import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";

type Row = { empresaOperadoraId: number; empresaOperadora: { isActive: boolean } } | null;
const finders = {
  ticket: vi.fn<(a: any) => Promise<Row>>(),
  totem: vi.fn<(a: any) => Promise<Row>>(),
  displaySettings: vi.fn<(a: any) => Promise<Row>>(),
  service: vi.fn<(a: any) => Promise<Row>>(),
  unit: vi.fn<(a: any) => Promise<Row>>(),
};
const empresaFindFirst = vi.fn();
vi.mock("../../../../platform/db/prisma.ts", () => ({
  dbUnscoped: () => ({
    ticket: { findUnique: finders.ticket },
    totem: { findUnique: finders.totem },
    displaySettings: { findUnique: finders.displaySettings },
    service: { findUnique: finders.service },
    unit: { findUnique: finders.unit },
    empresaOperadora: { findFirst: empresaFindFirst },
  }),
}));

import { registerAccessGate, resetAccessGate } from "../../../../platform/billing/accessGate.ts";
import type { Identify } from "./publicTenant.ts";
const mw = await import("./publicTenant.ts");
const { currentEmpresaId } = await import("../../../../platform/tenant/tenantContext.ts");

const owned = (empresaOperadoraId: number, isActive = true): Row => ({ empresaOperadoraId, empresaOperadora: { isActive } });

function app(identify: Identify) {
  const a = new Hono();
  a.use("*", mw.tenantFromResources(identify));
  a.all("/*", (c) => c.json({ empresa: currentEmpresaId() }));
  return a;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("resolveEmpresaOf", () => {
  it.each([
    ["ticket", "ticket"],
    ["totem", "totem"],
    ["panel", "displaySettings"],
    ["service", "service"],
    ["unit", "unit"],
  ] as const)("%s: lê só empresaOperadoraId/isActive pelo id", async (kind, model) => {
    finders[model].mockResolvedValue(owned(4));
    expect(await mw.resolveEmpresaOf({ kind, id: 9 })).toBe(4);
    expect(finders[model]).toHaveBeenCalledWith({
      where: { id: 9 },
      select: { empresaOperadoraId: true, empresaOperadora: { select: { isActive: true } } },
    });
  });

  it("inexistente ou empresa inativa => null", async () => {
    finders.ticket.mockResolvedValue(null);
    expect(await mw.resolveEmpresaOf({ kind: "ticket", id: 1 })).toBeNull();
    finders.ticket.mockResolvedValue(owned(2, false));
    expect(await mw.resolveEmpresaOf({ kind: "ticket", id: 1 })).toBeNull();
  });
});

describe("resolveEmpresaBySlug", () => {
  it("slug válido e ativo => id; slug malformado nem consulta", async () => {
    empresaFindFirst.mockResolvedValue({ id: 6 });
    expect(await mw.resolveEmpresaBySlug("hemocentro-a")).toBe(6);
    expect(empresaFindFirst).toHaveBeenCalledWith({ where: { slug: "hemocentro-a", isActive: true }, select: { id: true } });
    empresaFindFirst.mockClear();
    for (const bad of ["", "A B", "../x", "-x", "x".repeat(64)]) expect(await mw.resolveEmpresaBySlug(bad)).toBeNull();
    expect(empresaFindFirst).not.toHaveBeenCalled();
  });

  it("slug inexistente => null", async () => {
    empresaFindFirst.mockResolvedValue(null);
    expect(await mw.resolveEmpresaBySlug("nada")).toBeNull();
  });
});

describe("tenantFromResources", () => {
  it("roda o handler no tenant da empresa dona do recurso", async () => {
    finders.ticket.mockResolvedValue(owned(5));
    const res = await app(async () => [{ kind: "ticket", id: 1 }]).request("/x");
    expect(await res.json()).toEqual({ empresa: 5 });
  });

  it("sem identificador resolvível => 404 RESOURCE_NOT_FOUND (não consulta nada)", async () => {
    const res = await app(async () => []).request("/x");
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe("NOT_FOUND");
    expect(finders.ticket).not.toHaveBeenCalled();
  });

  it("recurso inexistente ou de empresa inativa => 404 (os dois casos indistinguíveis)", async () => {
    finders.totem.mockResolvedValue(null);
    expect((await app(async () => [{ kind: "totem", id: 1 }]).request("/x")).status).toBe(404);
    finders.totem.mockResolvedValue(owned(3, false));
    expect((await app(async () => [{ kind: "totem", id: 1 }]).request("/x")).status).toBe(404);
  });

  it("totem de B com serviço de A => 422 TENANT_MISMATCH e o handler NÃO roda", async () => {
    finders.totem.mockResolvedValue(owned(2));
    finders.service.mockResolvedValue(owned(1));
    const handler = vi.fn();
    const a = new Hono();
    a.use("*", mw.tenantFromResources(async () => [{ kind: "totem", id: 1 }, { kind: "service", id: 1 }]));
    a.all("/*", (c) => (handler(), c.json({})));
    const res = await a.request("/x");
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("TENANT_MISMATCH");
    expect(handler).not.toHaveBeenCalled();
  });

  it("todos os recursos da MESMA empresa => segue; um inexistente no meio => 404", async () => {
    finders.totem.mockResolvedValue(owned(2));
    finders.service.mockResolvedValue(owned(2));
    finders.unit.mockResolvedValue(owned(2));
    const ok = await app(async () => [{ kind: "totem", id: 1 }, { kind: "service", id: 1 }, { kind: "unit", id: 1 }]).request("/x");
    expect(await ok.json()).toEqual({ empresa: 2 });
    finders.service.mockResolvedValue(null);
    expect((await app(async () => [{ kind: "totem", id: 1 }, { kind: "service", id: 1 }]).request("/x")).status).toBe(404);
  });

  it("a função identify pode encerrar com a própria resposta (ex.: 400)", async () => {
    const res = await app(async (c) => c.json({ error: "x" }, 400)).request("/x");
    expect(res.status).toBe(400);
  });
});

describe("positiveInt", () => {
  it.each([[5, 5], ["7", 7], [" 8 ", 8], ["0012", 12]])("%j => %j", (v, out) => expect(mw.positiveInt(v)).toBe(out));
  it.each([[0], [-1], [1.5], ["1.5"], ["abc"], [null], [undefined], [true], ["1234567890"], [2_147_483_648]])("%j => null", (v) => expect(mw.positiveInt(v)).toBeNull());
});

describe("identificadores", () => {
  const run = async (identify: Identify, url: string, init?: RequestInit, route = "/*") => {
    let out: unknown;
    const a = new Hono();
    a.all(route, async (c) => {
      out = await identify(c);
      return out instanceof Response ? out : c.json({});
    });
    const res = await a.request(url, init);
    return { out, res };
  };

  it("identifyTicketBody: totem/service/unit válidos; corpo inválido => 400", async () => {
    const post = (body: string) => ({ method: "POST", headers: { "content-type": "application/json" }, body });
    expect((await run(mw.identifyTicketBody, "/", post(JSON.stringify({ totem_id: 1, service_id: "2", unit_id: 3, x: 1 })))).out).toEqual([
      { kind: "totem", id: 1 },
      { kind: "service", id: 2 },
      { kind: "unit", id: 3 },
    ]);
    expect((await run(mw.identifyTicketBody, "/", post(JSON.stringify({ service_id: "abc" })))).out).toEqual([]);
    for (const bad of ["not json", "[]", "null"]) expect((await run(mw.identifyTicketBody, "/", post(bad))).res.status).toBe(400);
  });

  it("identifyTicketParam: id válido => ticket; malformado => 400 (contrato anterior)", async () => {
    expect((await run(mw.identifyTicketParam, "/7", undefined, "/:id")).out).toEqual([{ kind: "ticket", id: 7 }]);
    expect((await run(mw.identifyTicketParam, "/abc", undefined, "/:id")).res.status).toBe(400);
  });

  it("identifyPanelParam: painel do caminho; ausente/inválido => []", async () => {
    expect((await run(mw.identifyPanelParam, "/3", undefined, "/:panelId?")).out).toEqual([{ kind: "panel", id: 3 }]);
    expect((await run(mw.identifyPanelParam, "/", undefined, "/:panelId?")).out).toEqual([]);
    expect((await run(mw.identifyPanelParam, "/x", undefined, "/:panelId?")).out).toEqual([]);
  });

  it("identifyServicesQuery: totem_id/unit_id da query; nenhum => []", async () => {
    expect((await run(mw.identifyServicesQuery, "/?totem_id=2&unit_id=5")).out).toEqual([{ kind: "totem", id: 2 }, { kind: "unit", id: 5 }]);
    expect((await run(mw.identifyServicesQuery, "/")).out).toEqual([]);
  });
});

describe("tenantFromEmpresaSlug", () => {
  const build = () => {
    const a = new Hono();
    a.use("*", mw.tenantFromEmpresaSlug);
    a.get("/*", (c) => c.json({ empresa: currentEmpresaId() }));
    return a;
  };

  it("?empresa=slug ativo roda no tenant da empresa (slug normalizado)", async () => {
    empresaFindFirst.mockResolvedValue({ id: 12 });
    const res = await build().request("/?empresa=%20Hemo-A%20");
    expect(await res.json()).toEqual({ empresa: 12 });
    expect(empresaFindFirst.mock.calls[0][0].where.slug).toBe("hemo-a");
  });

  it("sem ?empresa, slug desconhecido ou inativo => 404", async () => {
    expect((await build().request("/")).status).toBe(404);
    empresaFindFirst.mockResolvedValue(null);
    expect((await build().request("/?empresa=nao-existe")).status).toBe(404);
  });
});

const blockedGate = () =>
  registerAccessGate({ check: async (_id, surface) => (surface === "publico" ? { allowed: false, state: "SUSPENSA", code: "BILLING_SUSPENDED", message: "Acesso suspenso" } : { allowed: true, state: "ATIVA" }) });

describe("publicTenant: gate de cobrança (superfície publico)", () => {
  afterEach(() => resetAccessGate());

  it("empresa bloqueada => 402 com code/state e X-Billing-State; a rota não executa; liberada segue", async () => {
    finders.totem.mockResolvedValue(owned(5));
    const identify: Identify = async () => [{ kind: "totem", id: 1 }];
    blockedGate();
    const res = await app(identify).request("/x");
    expect(res.status).toBe(402);
    expect(res.headers.get("x-billing-state")).toBe("SUSPENSA");
    expect(await res.json()).toMatchObject({ code: "BILLING_SUSPENDED", state: "SUSPENSA" });
    resetAccessGate();
    expect((await app(identify).request("/x")).status).toBe(200);
  });

  it("tenantFromEmpresaSlug também passa pelo gate", async () => {
    empresaFindFirst.mockResolvedValue({ id: 5 });
    const a = new Hono();
    a.get("/p", mw.tenantFromEmpresaSlug, (c) => c.json({ ok: true }));
    blockedGate();
    expect((await a.request("/p?empresa=alfa")).status).toBe(402);
  });
});
