import { beforeEach, describe, expect, it } from "vitest";
import { createCobrancaHarness, type CobrancaHarness } from "../../../test/cobrancaFakes.ts";

let h: CobrancaHarness;
const svc = () => h.cobranca.services.contas;
const conta = (empresaId = 5) => h.store.contas.find((c) => c.empresaId === empresaId)!;

beforeEach(() => {
  h = createCobrancaHarness();
});

describe("ContaService", () => {
  it("aoCriarEmpresa: conta em TRIAL; trial 0 já vence (AVISO)", async () => {
    await svc().aoCriarEmpresa(5);
    expect(conta().accessState).toBe("TRIAL");
    h.store.regua = { ...h.store.regua!, trialDays: 0 };
    await svc().aoCriarEmpresa(6);
    expect(conta(6).accessState).toBe("AVISO");
  });

  it("isenção: motivo obrigatório; concede (ISENTA) e revoga (volta a TRIAL com trial da régua), auditando e gravando histórico", async () => {
    await svc().aoCriarEmpresa(5);
    await expect(svc().definirIsencao(1, 5, { exempt: true, motivo: null })).rejects.toMatchObject({ code: "MOTIVO_REQUIRED" });
    const r = await svc().definirIsencao(1, 5, { exempt: true, motivo: "parceiro" });
    expect(r.conta.accessState).toBe("ISENTA");
    expect(conta()).toMatchObject({ exempt: true, exemptReason: "parceiro", accessState: "ISENTA" });
    expect(h.store.audit.at(-1)).toMatchObject({ empresaId: 5, actorUserId: 1, action: "conta.isencao_definida", motivo: "parceiro" });
    h.store.contas[0] = { ...conta(), trialEndsAt: null };
    const rev = await svc().definirIsencao(1, 5, { exempt: false, motivo: "fim do acordo" });
    expect(rev.conta.accessState).toBe("TRIAL");
    expect(conta().exempt).toBe(false);
    expect(conta().trialEndsAt).not.toBeNull();
    expect(h.store.historico.map((x) => [x.de, x.para, x.source])).toEqual([["TRIAL", "ISENTA", "super_admin"], ["ISENTA", "TRIAL", "super_admin"]]);
  });

  it("a isenção permanente da Padrão não pode ser revogada", async () => {
    await svc().aoCriarEmpresa(1);
    h.store.contas[0] = { ...conta(1), exempt: true, exemptReason: "padrao", accessState: "ISENTA" };
    await expect(svc().definirIsencao(1, 1, { exempt: false, motivo: "tentativa" })).rejects.toMatchObject({ code: "ISENCAO_PERMANENTE" });
    expect(conta(1).exempt).toBe(true);
  });

  it("sem conta => 404 (isenção, trial e reavaliação)", async () => {
    await expect(svc().definirIsencao(1, 9, { exempt: true, motivo: "parceria" })).rejects.toMatchObject({ kind: "not_found" });
    await expect(svc().definirTrial(1, 9, { trialEndsAt: new Date(), motivo: "teste" })).rejects.toMatchObject({ kind: "not_found" });
    await expect(svc().reavaliar(1, 9)).rejects.toMatchObject({ kind: "not_found" });
  });

  it("trial: define a data, audita e reavalia (data no passado vence)", async () => {
    await svc().aoCriarEmpresa(5);
    await expect(svc().definirTrial(1, 5, { trialEndsAt: new Date(), motivo: " " })).rejects.toMatchObject({ code: "MOTIVO_REQUIRED" });
    const r = await svc().definirTrial(1, 5, { trialEndsAt: new Date(h.clock.current.getTime() - 40 * 86_400_000), motivo: "teste vencido" });
    expect(r.conta.accessState).toBe("SUSPENSA");
    expect(h.store.audit.at(-1)).toMatchObject({ action: "conta.trial_definido" });
  });

  it("reavaliar audita; listar filtra; obter devolve régua efetiva e override; empresa sem conta 404", async () => {
    await svc().aoCriarEmpresa(5);
    await svc().aoCriarEmpresa(6);
    await svc().reavaliar(2, 5);
    expect(h.store.audit.at(-1)).toMatchObject({ action: "conta.reavaliada", actorUserId: 2 });
    expect(await svc().listar({ estado: "TRIAL" })).toHaveLength(2);
    expect(await svc().listar({ isenta: true })).toHaveLength(0);
    expect(await svc().listar({ busca: "e6" })).toHaveLength(1);
    h.store.overrides.set(5, { diasRestrita: 12 });
    const o = await svc().obter(5);
    expect(o.reguaEfetiva.diasRestrita).toBe(12);
    expect(o.reguaOverride).toEqual({ diasRestrita: 12 });
    await expect(svc().obter(99)).rejects.toMatchObject({ kind: "not_found" });
  });
});
