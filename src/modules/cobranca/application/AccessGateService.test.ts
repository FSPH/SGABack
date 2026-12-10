import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCobrancaHarness, type CobrancaHarness } from "../../../test/cobrancaFakes.ts";
import { TtlCache } from "../../../platform/cache/TtlCache.ts";
import { AccessGateService } from "./AccessGateService.ts";
import type { EstadoAcesso } from "../domain/estadoAcesso.ts";
import { checkAccess, registerAccessGate, resetAccessGate } from "../../../platform/billing/accessGate.ts";

let h: CobrancaHarness;
const gate = () => h.cobranca.gate;
const DIA = 86_400_000;

async function contaEmEstado(empresaId: number, estado: string, extra: Record<string, unknown> = {}) {
  const c = await h.cobranca.avaliacao.garantirConta(empresaId);
  const i = h.store.contas.findIndex((x) => x.id === c.id);
  h.store.contas[i] = { ...c, accessState: estado as never, nextReviewAt: new Date(h.clock.current.getTime() + DIA), exempt: estado === "ISENTA", exemptReason: estado === "ISENTA" ? "x" : null, ...extra };
}

beforeEach(() => {
  h = createCobrancaHarness();
  resetAccessGate();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("AccessGateService", () => {
  it("decide pela política do estado gravado", async () => {
    await contaEmEstado(1, "RESTRITA");
    await contaEmEstado(2, "SUSPENSA");
    await contaEmEstado(3, "ATIVA");
    expect(await gate().check(1, "admin_escrita")).toMatchObject({ allowed: false, code: "BILLING_RESTRICTED" });
    expect(await gate().check(1, "operacao")).toMatchObject({ allowed: true, state: "RESTRITA" });
    expect(await gate().check(2, "operacao")).toMatchObject({ allowed: false, code: "BILLING_SUSPENDED" });
    expect(await gate().check(2, "auth_assinatura")).toMatchObject({ allowed: true });
    expect(await gate().check(3, "admin_escrita")).toEqual({ allowed: true, state: "ATIVA" });
  });

  it("isenta sempre passa; empresa sem conta é criada em TRIAL (cura) e passa", async () => {
    await contaEmEstado(1, "ISENTA");
    expect(await gate().check(1, "publico")).toEqual({ allowed: true, state: "ISENTA" });
    expect(await gate().check(9, "operacao")).toEqual({ allowed: true, state: "TRIAL" });
    expect(h.store.contas.some((c) => c.empresaId === 9)).toBe(true);
  });

  it("cache curto: o 2º check não vai ao banco; invalidar e expirar refazem", async () => {
    await contaEmEstado(1, "SUSPENSA");
    let t = 0;
    const g = new AccessGateService(h.uow, h.cobranca.avaliacao, h.clock, new TtlCache<EstadoAcesso>(1000, () => t));
    await g.check(1, "operacao");
    h.store.contas[0] = { ...h.store.contas[0], accessState: "ATIVA" };
    expect(await g.check(1, "operacao")).toMatchObject({ allowed: false }); // ainda no cache
    g.invalidar(1);
    expect(await g.check(1, "operacao")).toMatchObject({ allowed: true });
    h.store.contas[0] = { ...h.store.contas[0], accessState: "SUSPENSA" };
    t = 1001; // TTL vencido
    expect(await g.check(1, "operacao")).toMatchObject({ allowed: false });
  });

  it("revisão vencida reavalia (o tempo passando muda o estado sem job)", async () => {
    await contaEmEstado(1, "TRIAL", { trialEndsAt: new Date(h.clock.current.getTime() - 40 * DIA), nextReviewAt: new Date(h.clock.current.getTime() - 1000) });
    expect(await gate().check(1, "operacao")).toMatchObject({ allowed: false, state: "SUSPENSA" });
  });

  it("banco fora: usa o cache vencido; sem cache lança (o checkAccess da platform libera, fail-open)", async () => {
    await contaEmEstado(1, "SUSPENSA");
    let t = 0;
    const g = new AccessGateService(h.uow, h.cobranca.avaliacao, h.clock, new TtlCache<EstadoAcesso>(1000, () => t));
    await g.check(1, "operacao");
    t = 5000; // vencido
    vi.spyOn(h.uow, "repos", "get").mockImplementation(() => { throw new Error("banco fora"); });
    expect(await g.check(1, "operacao")).toMatchObject({ allowed: false, state: "SUSPENSA" });
    await expect(g.check(77, "operacao")).rejects.toThrow("banco fora");
    registerAccessGate(g);
    expect(await checkAccess(77, "operacao")).toEqual({ allowed: true, state: null });
    resetAccessGate();
  });

  it("falha na reavaliação mantém o estado gravado", async () => {
    await contaEmEstado(1, "RESTRITA", { nextReviewAt: new Date(h.clock.current.getTime() - 1000) });
    vi.spyOn(h.cobranca.avaliacao, "reavaliar").mockRejectedValue(new Error("falhou"));
    expect(await gate().check(1, "admin_escrita")).toMatchObject({ allowed: false, state: "RESTRITA" });
  });
});
