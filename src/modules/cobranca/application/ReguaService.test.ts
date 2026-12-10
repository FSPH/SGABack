import { beforeEach, describe, expect, it } from "vitest";
import { createCobrancaHarness, type CobrancaHarness } from "../../../test/cobrancaFakes.ts";
import { REGUA_PADRAO } from "../domain/regua.ts";

let h: CobrancaHarness;
const svc = () => h.cobranca.services.regua;
const nova = (over: Record<string, unknown> = {}) => ({ ...REGUA_PADRAO, trialDays: 0, diasRestrita: 7, motivo: "política 2027", ...over }) as Parameters<ReturnType<typeof svc>["atualizarGlobal"]>[1];

beforeEach(() => {
  h = createCobrancaHarness();
});

describe("ReguaService", () => {
  it("obterGlobal devolve a régua; sem linha no banco devolve o padrão", async () => {
    expect(await svc().obterGlobal()).toEqual(REGUA_PADRAO);
    h.store.regua = null;
    expect(await svc().obterGlobal()).toEqual(REGUA_PADRAO);
  });

  it("atualiza (trial 0 permitido), grava quem alterou e audita antes/depois com o motivo", async () => {
    const r = await svc().atualizarGlobal(9, nova());
    expect(r).toEqual({ ...REGUA_PADRAO, trialDays: 0, diasRestrita: 7 });
    expect(h.store.regua).toEqual(r);
    expect(h.store.reguaUpdatedBy).toBe(9);
    expect(h.store.audit).toEqual([
      { empresaId: null, actorUserId: 9, action: "regua.atualizada", motivo: "política 2027", details: { antes: REGUA_PADRAO, depois: r } },
    ]);
  });

  it("não deixa o motivo vazar para a régua gravada", async () => {
    await svc().atualizarGlobal(9, nova());
    expect(Object.keys(h.store.regua!).sort()).toEqual(["diasAviso", "diasCortada", "diasRestrita", "diasSuspensa", "staleHours", "trialDays"]);
  });

  it("ordem não estritamente crescente => 422 INVALID_REGUA e nada muda", async () => {
    await expect(svc().atualizarGlobal(9, nova({ diasRestrita: 0 }))).rejects.toMatchObject({ kind: "invalid", code: "INVALID_REGUA" });
    await expect(svc().atualizarGlobal(9, nova({ diasSuspensa: 5 }))).rejects.toMatchObject({ code: "INVALID_REGUA" });
    expect(h.store.regua).toEqual(REGUA_PADRAO);
    expect(h.store.audit).toEqual([]);
  });

  it("fora dos limites => 422; motivo obrigatório => 400", async () => {
    await expect(svc().atualizarGlobal(9, nova({ trialDays: 366 }))).rejects.toMatchObject({ code: "INVALID_REGUA" });
    await expect(svc().atualizarGlobal(9, nova({ staleHours: 0 }))).rejects.toMatchObject({ code: "INVALID_REGUA" });
    await expect(svc().atualizarGlobal(9, nova({ motivo: null }))).rejects.toMatchObject({ kind: "validation", code: "MOTIVO_REQUIRED" });
  });
});

describe("ReguaService: override por empresa", () => {
  beforeEach(async () => {
    await h.cobranca.avaliacao.garantirConta(5);
  });

  it("define (campos ausentes herdam), devolve a efetiva, audita e dispara a reavaliação", async () => {
    const r = await svc().definirOverride(3, 5, { diasRestrita: 5, diasSuspensa: 15, motivo: "cliente especial" } as never);
    expect(r.efetiva).toEqual({ ...REGUA_PADRAO, diasRestrita: 5, diasSuspensa: 15 });
    expect(h.store.overrides.get(5)).toEqual({ diasRestrita: 5, diasSuspensa: 15 });
    expect(h.store.audit.at(-1)).toMatchObject({ empresaId: 5, actorUserId: 3, action: "regua.override_definida", motivo: "cliente especial" });
    expect(await svc().obterOverride(5)).toEqual({ diasRestrita: 5, diasSuspensa: 15 });
  });

  it("valida o RESULTADO mesclado (422), exige motivo e ao menos um campo, e a empresa precisa de conta (404)", async () => {
    await expect(svc().definirOverride(3, 5, { diasRestrita: 40, motivo: "ordem errada" } as never)).rejects.toMatchObject({ code: "INVALID_REGUA" });
    await expect(svc().definirOverride(3, 5, { diasRestrita: 5 } as never)).rejects.toMatchObject({ code: "MOTIVO_REQUIRED" });
    await expect(svc().definirOverride(3, 5, { motivo: "nada" } as never)).rejects.toMatchObject({ code: "REGUA_OVERRIDE_VAZIO" });
    await expect(svc().definirOverride(3, 99, { diasRestrita: 5, motivo: "sem conta" } as never)).rejects.toMatchObject({ kind: "not_found" });
    expect(h.store.overrides.size).toBe(0);
  });

  it("remove (audita); remover o que não existe é 404; sem motivo 400", async () => {
    await svc().definirOverride(3, 5, { diasRestrita: 5, motivo: "temporário" } as never);
    await expect(svc().removerOverride(3, 5, null)).rejects.toMatchObject({ code: "MOTIVO_REQUIRED" });
    await svc().removerOverride(3, 5, "fim do acordo");
    expect(h.store.overrides.has(5)).toBe(false);
    expect(h.store.audit.at(-1)).toMatchObject({ action: "regua.override_removida" });
    await expect(svc().removerOverride(3, 5, "de novo")).rejects.toMatchObject({ kind: "not_found" });
  });
});
