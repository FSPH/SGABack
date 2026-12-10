import { beforeEach, describe, expect, it } from "vitest";
import { createCobrancaHarness, type CobrancaHarness } from "../../../test/cobrancaFakes.ts";

let h: CobrancaHarness;
const DIA = 86_400_000;
const avaliacao = () => h.cobranca.avaliacao;
const conta = () => h.store.contas[0];

beforeEach(() => {
  h = createCobrancaHarness();
});

describe("AvaliacaoService", () => {
  it("garantirConta cria em TRIAL com trial_ends_at = agora + trial_days e é idempotente", async () => {
    const c = await avaliacao().garantirConta(5);
    expect(c).toMatchObject({ empresaId: 5, accessState: "TRIAL", exempt: false });
    expect(c.trialEndsAt!.getTime()).toBe(h.clock.current.getTime() + 14 * DIA);
    await avaliacao().garantirConta(5);
    expect(h.store.contas).toHaveLength(1);
  });

  it("trial_days 0 => a conta nasce vencida: a 1ª reavaliação vai a AVISO e grava histórico", async () => {
    h.store.regua = { ...h.store.regua!, trialDays: 0 };
    const r = await avaliacao().reavaliar(5, { source: "sistema" });
    expect(r).toMatchObject({ mudou: true, estadoAnterior: "TRIAL" });
    expect(conta().accessState).toBe("AVISO");
    expect(h.store.historico).toEqual([expect.objectContaining({ de: "TRIAL", para: "AVISO", source: "sistema" })]);
    expect(conta().nextReviewAt).not.toBeNull();
    expect(conta().entitlementsVersion).toBe(1);
  });

  it("override da empresa muda o trial e os degraus", async () => {
    h.store.overrides.set(5, { trialDays: 3 });
    const c = await avaliacao().garantirConta(5);
    expect(c.trialEndsAt!.getTime()).toBe(h.clock.current.getTime() + 3 * DIA);
  });

  it("sem mudança só reagenda (sem histórico); trial em curso permanece TRIAL", async () => {
    const r = await avaliacao().reavaliar(5, { source: "sistema" });
    expect(r.mudou).toBe(false);
    expect(conta().accessState).toBe("TRIAL");
    expect(conta().nextReviewAt).not.toBeNull();
    expect(h.store.historico).toHaveLength(0);
  });

  it("fatura vencida com fatos frescos piora; pagar melhora na hora (e registra os dois no histórico)", async () => {
    await avaliacao().garantirConta(5);
    const c = conta();
    h.store.assinaturas.set(c.id, { status: "past_due", currentPeriodEnd: null, canceledAt: null, chavesContratadas: [] });
    h.store.contas[0] = { ...c, factsVerifiedAt: h.clock.current };
    h.store.faturas.push({ contaId: c.id, dueDate: new Date(h.clock.current.getTime() - 12 * DIA) });
    expect((await avaliacao().reavaliar(5, { source: "stripe" })).conta.accessState).toBe("RESTRITA");
    h.store.faturas.length = 0;
    expect((await avaliacao().reavaliar(5, { source: "stripe" })).conta.accessState).toBe("ATIVA");
    expect(h.store.historico.map((x) => [x.de, x.para])).toEqual([["TRIAL", "RESTRITA"], ["RESTRITA", "ATIVA"]]);
  });

  it("fatos velhos não pioram", async () => {
    await avaliacao().garantirConta(5);
    const c = conta();
    h.store.assinaturas.set(c.id, { status: "active", currentPeriodEnd: null, canceledAt: null, chavesContratadas: [] });
    h.store.contas[0] = { ...c, accessState: "ATIVA", factsVerifiedAt: new Date(h.clock.current.getTime() - 100 * 3_600_000) };
    h.store.faturas.push({ contaId: c.id, dueDate: new Date(h.clock.current.getTime() - 90 * DIA) });
    const r = await avaliacao().reavaliar(5, { source: "sistema" });
    expect(r.conta.accessState).toBe("ATIVA");
    expect(r.avaliacao.motivo).toBe("fatos_desatualizados");
  });

  it("override incompatível com o global atual cai no global (não derruba)", async () => {
    h.store.overrides.set(5, { diasRestrita: 40 }); // 40 >= suspensa global (30): inválido
    await expect(avaliacao().reavaliar(5, { source: "sistema" })).resolves.toBeTruthy();
  });

  it("escrita otimista: se outro processo mudou o estado antes, não duplica o histórico", async () => {
    h.store.regua = { ...h.store.regua!, trialDays: 0 };
    await avaliacao().garantirConta(5);
    const repos = h.uow.repos;
    const original = repos.contas.aplicarEstado.bind(repos.contas);
    // simula a corrida: outro avaliador grava primeiro
    const uow = h.uow;
    const spy = uow.run.bind(uow);
    uow.run = async (fn) => spy(async (tx) => { await original(conta().id, { de: "TRIAL", para: "AVISO", since: h.clock.current, nextReviewAt: h.clock.current }); return fn(tx); });
    const r = await avaliacao().reavaliar(5, { source: "sistema" });
    expect(r.mudou).toBe(false);
    expect(h.store.historico).toHaveLength(0);
  });
});
