import { describe, expect, it } from "vitest";
import {
  AGENDA_OBRIGATORIA,
  CONVOCACAO_AUTO_DEFAULTS,
  ConvocacaoAutoInputSchema,
  agendaEfetivaErro,
  changedConvocacaoAutoFields,
  configEfetiva,
} from "./convocacaoAutomatica.ts";

const salva = (over: Partial<{ enabled: boolean; dddPrioritario: string; agendaId: number | null }> = {}) => ({
  enabled: false,
  dddPrioritario: "79",
  agendaId: null,
  ...over,
});

describe("ConvocacaoAutoInputSchema", () => {
  it("padrão: desligada, DDD 79, sem agenda", () => {
    expect(CONVOCACAO_AUTO_DEFAULTS).toEqual({ enabled: false, dddPrioritario: "79", agendaId: null });
  });
  it.each(["79", "11", "99", ""])("aceita o DDD %j", (ddd) => {
    expect(ConvocacaoAutoInputSchema.safeParse({ enabled: true, dddPrioritario: ddd }).success).toBe(true);
  });
  it.each(["7", "790", "07", "10", "ab", " 79", "7 9", "00"])("recusa o DDD %j", (ddd) => {
    expect(ConvocacaoAutoInputSchema.safeParse({ enabled: true, dddPrioritario: ddd }).success).toBe(false);
  });
  it("estrito: campo extra, tipo errado ou campo ausente são recusados", () => {
    expect(ConvocacaoAutoInputSchema.safeParse({ enabled: true, dddPrioritario: "79", extra: 1 }).success).toBe(false);
    expect(ConvocacaoAutoInputSchema.safeParse({ enabled: "sim", dddPrioritario: "79" }).success).toBe(false);
    expect(ConvocacaoAutoInputSchema.safeParse({ enabled: true }).success).toBe(false);
  });
  it("agendaId: opcional, inteiro positivo; null só com enabled=false", () => {
    expect(ConvocacaoAutoInputSchema.safeParse({ enabled: true, dddPrioritario: "79", agendaId: 3 }).success).toBe(true);
    expect(ConvocacaoAutoInputSchema.safeParse({ enabled: false, dddPrioritario: "79", agendaId: null }).success).toBe(true);
    const ligadaSemAgenda = ConvocacaoAutoInputSchema.safeParse({ enabled: true, dddPrioritario: "79", agendaId: null });
    expect(ligadaSemAgenda.success).toBe(false);
    expect(ligadaSemAgenda.error?.issues[0]).toMatchObject({ path: ["agendaId"], message: AGENDA_OBRIGATORIA });
    for (const agendaId of [0, -1, 1.5, "3", 2 ** 31]) {
      expect(ConvocacaoAutoInputSchema.safeParse({ enabled: false, dddPrioritario: "79", agendaId }).success, String(agendaId)).toBe(false);
    }
  });
});

describe("configEfetiva + agendaEfetivaErro (entrada nova ou valor salvo)", () => {
  it("agendaId ausente mantém a salva; presente (inclusive null) substitui", () => {
    expect(configEfetiva(salva({ agendaId: 4 }), { enabled: true, dddPrioritario: "11" })).toEqual({ enabled: true, dddPrioritario: "11", agendaId: 4 });
    expect(configEfetiva(salva({ agendaId: 4 }), { enabled: false, dddPrioritario: "79", agendaId: null }).agendaId).toBeNull();
    expect(configEfetiva(salva({ agendaId: 4 }), { enabled: true, dddPrioritario: "79", agendaId: 9 }).agendaId).toBe(9);
  });
  it("ligada sem agenda efetiva => erro do campo; desligada ou com agenda => null", () => {
    expect(agendaEfetivaErro(salva({ enabled: true }))).toBe(AGENDA_OBRIGATORIA);
    expect(agendaEfetivaErro(salva({ enabled: true, agendaId: 4 }))).toBeNull();
    expect(agendaEfetivaErro(salva())).toBeNull();
  });
});

describe("changedConvocacaoAutoFields", () => {
  it("devolve só os NOMES dos campos que mudaram (agendaId incluído)", () => {
    expect(changedConvocacaoAutoFields(salva(), salva({ enabled: true }))).toEqual(["enabled"]);
    expect(changedConvocacaoAutoFields(salva({ enabled: true }), salva({ enabled: true, dddPrioritario: "" }))).toEqual(["dddPrioritario"]);
    expect(changedConvocacaoAutoFields(salva(), salva({ agendaId: 3 }))).toEqual(["agendaId"]);
    expect(changedConvocacaoAutoFields(salva({ enabled: true }), salva({ enabled: true }))).toEqual([]);
  });
});
