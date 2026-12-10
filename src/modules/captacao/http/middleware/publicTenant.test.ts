import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

const unscoped = vi.hoisted(() => ({
  empresaOperadora: { findFirst: vi.fn() },
  captacaoAgendamento: { findUnique: vi.fn() },
  captacaoCampanha: { findUnique: vi.fn() },
}));
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: vi.fn(), dbUnscoped: () => unscoped }));

import { registerAccessGate, resetAccessGate } from "../../../../platform/billing/accessGate.ts";
import { currentEmpresaId } from "../../../../platform/tenant/tenantContext.ts";
import { generateToken } from "../../infra/captacaoToken.ts";
import { tenantFromAppointmentToken, tenantFromEmpresaPath, tenantFromInviteShortCode } from "./publicTenant.ts";

const row = (empresaOperadoraId: number, slug: string, isActive = true) => ({ empresaOperadoraId, empresaOperadora: { isActive, slug } });

function appWith() {
  const app = new Hono();
  const echo = (c: import("hono").Context) => c.json({ empresaId: currentEmpresaId(), slug: c.get("publicEmpresaSlug") });
  app.get("/e/:empresa/x", tenantFromEmpresaPath, echo);
  app.get("/e/:empresa/agendamentos/:token", tenantFromAppointmentToken, echo);
  app.get("/agendamentos/:token", tenantFromAppointmentToken, echo);
  app.get("/convite-curto/:code", tenantFromInviteShortCode, echo);
  return app;
}

describe("publicTenant (empresa pelo recurso da rota pública)", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    unscoped.empresaOperadora.findFirst.mockImplementation(async ({ where }: { where: { slug: string } }) =>
      where.slug === "alfa" ? { id: 7 } : where.slug === "beta" ? { id: 8 } : null,
    );
  });

  it("slug da empresa ativa abre o contexto dessa empresa", async () => {
    const res = await appWith().request("/e/alfa/x");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ empresaId: 7, slug: "alfa" });
  });

  it("slug inexistente, inativo ou malformado => 404 (sem consultar o banco quando malformado)", async () => {
    expect((await appWith().request("/e/nao-existe/x")).status).toBe(404);
    const calls = unscoped.empresaOperadora.findFirst.mock.calls.length;
    expect((await appWith().request("/e/..%2Fx/x")).status).toBe(404);
    expect(unscoped.empresaOperadora.findFirst.mock.calls.length).toBe(calls);
  });

  it("token do agendamento resolve a empresa pelo registro (sem slug na URL)", async () => {
    unscoped.captacaoAgendamento.findUnique.mockResolvedValue(row(8, "beta"));
    const res = await appWith().request(`/agendamentos/${generateToken()}`);
    expect(await res.json()).toEqual({ empresaId: 8, slug: "beta" });
  });

  it("token inexistente, malformado ou de empresa inativa => 404", async () => {
    unscoped.captacaoAgendamento.findUnique.mockResolvedValueOnce(null);
    expect((await appWith().request(`/agendamentos/${generateToken()}`)).status).toBe(404);
    unscoped.captacaoAgendamento.findUnique.mockResolvedValueOnce(row(8, "beta", false));
    expect((await appWith().request(`/agendamentos/${generateToken()}`)).status).toBe(404);
    expect((await appWith().request("/agendamentos/curto")).status).toBe(404);
  });

  it("slug de uma empresa com token de outra => 422 TENANT_MISMATCH (nunca roda a rota)", async () => {
    unscoped.captacaoAgendamento.findUnique.mockResolvedValue(row(8, "beta"));
    const res = await appWith().request(`/e/alfa/agendamentos/${generateToken()}`);
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("TENANT_MISMATCH");
  });

  it("slug e token da MESMA empresa passam", async () => {
    unscoped.captacaoAgendamento.findUnique.mockResolvedValue(row(7, "alfa"));
    const res = await appWith().request(`/e/alfa/agendamentos/${generateToken()}`);
    expect(res.status).toBe(200);
  });

  it("código curto resolve pela campanha; inexistente => 404", async () => {
    unscoped.captacaoCampanha.findUnique.mockResolvedValueOnce(row(7, "alfa"));
    expect(await (await appWith().request("/convite-curto/ABCDEFGH")).json()).toEqual({ empresaId: 7, slug: "alfa" });
    unscoped.captacaoCampanha.findUnique.mockResolvedValueOnce(null);
    expect((await appWith().request("/convite-curto/ABCDEFGH")).status).toBe(404);
  });
});

const blockedGate = () =>
  registerAccessGate({ check: async (_id, surface) => (surface === "publico" ? { allowed: false, state: "SUSPENSA", code: "BILLING_SUSPENDED", message: "Acesso suspenso" } : { allowed: true, state: "ATIVA" }) });

describe("publicTenant (Captação): gate de cobrança", () => {
  afterEach(() => resetAccessGate());

  it("empresa bloqueada para publico => 402; liberada segue", async () => {
    unscoped.empresaOperadora.findFirst.mockResolvedValue({ id: 7 });
    blockedGate();
    const res = await appWith().request("/e/alfa/x");
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ code: "BILLING_SUSPENDED", state: "SUSPENSA" });
    resetAccessGate();
    expect((await appWith().request("/e/alfa/x")).status).toBe(200);
  });
});
