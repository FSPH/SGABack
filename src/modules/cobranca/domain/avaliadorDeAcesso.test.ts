import { describe, expect, it } from "vitest";
import { avaliarAcesso, fatosFrescos, type FatosDeAcesso } from "./avaliadorDeAcesso.ts";
import { REGUA_PADRAO } from "./regua.ts";

const TZ = "America/Sao_Paulo";
const NOW = new Date("2026-12-10T15:00:00Z"); // 12:00 em Sao Paulo
const base = (o: Partial<FatosDeAcesso> = {}): FatosDeAcesso => ({
  isenta: false, trialEndsAt: null, assinatura: { vigente: true, encerradaEm: null }, faturasEmAberto: [], factsVerifiedAt: NOW,
  regua: REGUA_PADRAO, now: NOW, timeZone: TZ, estadoAtual: "ATIVA", ...o,
});
const venc = (iso: string) => [{ dueDate: new Date(iso) }];

describe("avaliarAcesso", () => {
  it("isenta => ISENTA; trial em curso => TRIAL; assinatura em dia => ATIVA", () => {
    expect(avaliarAcesso(base({ isenta: true, estadoAtual: "ISENTA" })).estado).toBe("ISENTA");
    expect(avaliarAcesso(base({ assinatura: null, trialEndsAt: new Date("2026-12-20T00:00:00Z"), estadoAtual: "TRIAL" })).estado).toBe("TRIAL");
    expect(avaliarAcesso(base()).estado).toBe("ATIVA");
  });

  it("degraus pela régua em dias de calendário", () => {
    const d = (dias: number) => avaliarAcesso(base({ faturasEmAberto: venc(new Date(NOW.getTime() - dias * 86_400_000).toISOString()) })).estado;
    expect(d(-1)).toBe("ATIVA");
    expect(d(0)).toBe("AVISO");
    expect(d(9)).toBe("AVISO");
    expect(d(10)).toBe("RESTRITA");
    expect(d(30)).toBe("SUSPENSA");
    expect(d(60)).toBe("CORTADA");
  });

  it("fronteira de fuso: 23:59 BRT de ontem e 00:01 BRT de hoje (UTC já em outro dia)", () => {
    const regua = { ...REGUA_PADRAO, diasAviso: 1, diasRestrita: 2 };
    // vencida 2026-12-09 23:59 BRT (02:59Z do dia 10); agora 2026-12-10 00:01 BRT (03:01Z) => 1 dia de calendário
    const now = new Date("2026-12-10T03:01:00Z");
    const r = avaliarAcesso(base({ now, regua, factsVerifiedAt: now, faturasEmAberto: venc("2026-12-10T02:59:00Z") }));
    expect(r.diasDeAtraso).toBe(1);
    expect(r.estado).toBe("AVISO");
    // às 23:58 BRT ainda é o mesmo dia do vencimento => 0
    const antes = new Date("2026-12-10T02:58:00Z");
    expect(avaliarAcesso(base({ now: antes, regua, factsVerifiedAt: antes, faturasEmAberto: venc("2026-12-10T02:00:00Z") })).diasDeAtraso).toBe(0);
  });

  it("vence na data: aviso 0 => AVISO no dia do vencimento, mesmo antes da hora", () => {
    const r = avaliarAcesso(base({ faturasEmAberto: venc("2026-12-10T23:00:00Z") }));
    expect(r.estado).toBe("AVISO");
  });

  it("trial vencido sem assinatura conta o atraso desde trial_ends_at; trial 0 já vence", () => {
    const t0 = avaliarAcesso(base({ assinatura: null, trialEndsAt: NOW, estadoAtual: "TRIAL" }));
    expect(t0.estado).toBe("AVISO");
    const antigo = avaliarAcesso(base({ assinatura: null, trialEndsAt: new Date("2026-10-01T00:00:00Z"), estadoAtual: "TRIAL" }));
    expect(antigo.estado).toBe("CORTADA");
  });

  it("assinatura encerrada conta desde o encerramento", () => {
    const r = avaliarAcesso(base({ assinatura: { vigente: false, encerradaEm: new Date("2026-11-20T12:00:00Z") }, estadoAtual: "ATIVA" }));
    expect(r.estado).toBe("RESTRITA");
  });

  it("fatos velhos não pioram, mas fatos frescos sim", () => {
    const faturasEmAberto = venc("2026-10-01T00:00:00Z");
    const velho = new Date(NOW.getTime() - 49 * 3_600_000);
    const r = avaliarAcesso(base({ faturasEmAberto, factsVerifiedAt: velho, estadoAtual: "ATIVA" }));
    expect(r).toMatchObject({ estado: "ATIVA", motivo: "fatos_desatualizados" });
    expect(avaliarAcesso(base({ faturasEmAberto, factsVerifiedAt: velho, estadoAtual: "AVISO" })).estado).toBe("AVISO");
    expect(avaliarAcesso(base({ faturasEmAberto, factsVerifiedAt: null })).estado).toBe("ATIVA");
    expect(avaliarAcesso(base({ faturasEmAberto, factsVerifiedAt: new Date(NOW.getTime() - 47 * 3_600_000) })).estado).toBe("CORTADA");
  });

  it("fatos velhos NÃO impedem melhorar: pagar (sem fatura em aberto) volta a ATIVA na hora", () => {
    const velho = new Date(NOW.getTime() - 500 * 3_600_000);
    expect(avaliarAcesso(base({ estadoAtual: "SUSPENSA", factsVerifiedAt: velho })).estado).toBe("ATIVA");
    expect(avaliarAcesso(base({ estadoAtual: "CORTADA", factsVerifiedAt: velho, isenta: true })).estado).toBe("ISENTA");
  });

  it("isenção revogada com ISENTA gravada: usa ATIVA como base (nunca devolve ISENTA)", () => {
    const r = avaliarAcesso(base({ estadoAtual: "ISENTA", faturasEmAberto: venc("2026-10-01T00:00:00Z"), factsVerifiedAt: null }));
    expect(r.estado).toBe("ATIVA");
  });

  it("sem nada do Stripe os fatos são locais (frescos): trial vencido piora mesmo sem facts_verified_at", () => {
    const f = base({ assinatura: null, trialEndsAt: new Date("2026-11-01T00:00:00Z"), factsVerifiedAt: null, estadoAtual: "TRIAL" });
    expect(fatosFrescos(f)).toBe(true);
    expect(avaliarAcesso(f).estado).toBe("SUSPENSA");
  });

  it("próxima revisão: início do dia do próximo degrau, limitado a 6 h; trial em curso: fim do trial", () => {
    const r = avaliarAcesso(base({ faturasEmAberto: venc("2026-12-10T15:00:00Z") })); // AVISO hoje; restrita em 10 dias => limitado a 6h
    expect(r.proximaRevisaoEm.getTime()).toBe(NOW.getTime() + 6 * 3_600_000);
    const trial = avaliarAcesso(base({ assinatura: null, trialEndsAt: new Date("2026-12-10T16:00:00Z"), estadoAtual: "TRIAL" }));
    expect(trial.proximaRevisaoEm.toISOString()).toBe("2026-12-10T16:00:00.000Z");
    const noite = new Date("2026-12-10T01:00:00Z"); // 22:00 BRT do dia 9; degrau "restrita" cai às 00:00 BRT do dia 10 (03:00Z)
    const r2 = avaliarAcesso(base({ now: noite, factsVerifiedAt: noite, faturasEmAberto: venc("2026-11-30T15:00:00Z") }));
    expect(r2.estado).toBe("AVISO");
    expect(r2.proximaRevisaoEm.toISOString()).toBe("2026-12-10T03:00:00.000Z");
  });
});
