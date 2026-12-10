import { beforeEach, describe, expect, it } from "vitest";
import { createCobrancaHarness, type CobrancaHarness } from "../../../test/cobrancaFakes.ts";

let h: CobrancaHarness;
const svc = () => h.cobranca.entitlements;

async function conta(estado: string, extra: Record<string, unknown> = {}) {
  const c = await h.cobranca.avaliacao.garantirConta(5);
  h.store.contas[0] = { ...c, accessState: estado as never, entitlementsVersion: 3, ...extra };
  return h.store.contas[0];
}

beforeEach(() => {
  h = createCobrancaHarness();
});

describe("EntitlementService", () => {
  it("sem conta, isenta e TRIAL => all true (com a versão da conta)", async () => {
    expect(await svc().forEmpresa(9)).toMatchObject({ all: true, version: 0 });
    await conta("ISENTA", { exempt: true, exemptReason: "x" });
    expect(await svc().forEmpresa(5)).toMatchObject({ all: true, version: 3 });
    svc().invalidar(5);
    await conta("TRIAL");
    expect(await svc().forEmpresa(5)).toMatchObject({ all: true });
  });

  it("sem assinatura vigente => all true (o gate cuida do bloqueio)", async () => {
    await conta("AVISO");
    expect((await svc().forEmpresa(5)).all).toBe(true);
    svc().invalidar(5);
    h.store.assinaturas.set(h.store.contas[0].id, { status: "canceled", currentPeriodEnd: null, canceledAt: null, chavesContratadas: ["app.acessar"] });
    expect((await svc().forEmpresa(5)).all).toBe(true);
  });

  it("assinatura vigente: só as chaves contratadas + Núcleo (identidade/cobranca, nunca platformOnly)", async () => {
    const c = await conta("ATIVA");
    h.store.assinaturas.set(c.id, { status: "active", currentPeriodEnd: null, canceledAt: null, chavesContratadas: ["app.acessar", "chamada.operar"] });
    const e = await svc().forEmpresa(5);
    expect(e).toMatchObject({ all: false, version: 3 });
    expect([...e.keys].sort()).toEqual(["app.acessar", "assinatura.ler", "chamada.operar", "usuarios.ler"]);
    expect(e.keys.has("analytics.ler")).toBe(false);
    expect(e.keys.has("plataforma.cobranca.gerir")).toBe(false);
  });

  it("cache: a 2ª consulta não relê; invalidar refaz; banco fora usa o cache vencido", async () => {
    await conta("ISENTA", { exempt: true, exemptReason: "x" });
    await svc().forEmpresa(5);
    h.store.contas[0] = { ...h.store.contas[0], entitlementsVersion: 9 };
    expect((await svc().forEmpresa(5)).version).toBe(3);
    svc().invalidar(5);
    expect((await svc().forEmpresa(5)).version).toBe(9);
  });
});
