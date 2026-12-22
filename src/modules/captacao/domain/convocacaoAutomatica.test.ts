import { describe, expect, it } from "vitest";
import {
  AGENDA_OBRIGATORIA,
  CONVOCACAO_AUTO_DEFAULTS,
  ConvocacaoAutoInputSchema,
  agendaEfetivaErro,
  changedConvocacaoAutoFields,
  configEfetiva,
  type ConvocacaoAutoSalva,
} from "./convocacaoAutomatica.ts";

const salva = (over: Partial<ConvocacaoAutoSalva> = {}): ConvocacaoAutoSalva => ({ ...CONVOCACAO_AUTO_DEFAULTS, ...over });

describe("ConvocacaoAutoInputSchema", () => {
  it("padrão: desligada, DDD 79, sem agenda, só o tipo exato, fila por frequência e recência, teto 500, cooldown do servidor", () => {
    expect(CONVOCACAO_AUTO_DEFAULTS).toEqual({
      enabled: false, dddPrioritario: "79", agendaId: null,
      tipoAlvo: "EXATO", priorizarFrequencia: true, priorizarRecencia: true, maxDestinatarios: 500, cooldownDias: null,
    });
  });
  it("parâmetros da fila: opcionais, validados e estritos", () => {
    const ok = (extra: object) => ConvocacaoAutoInputSchema.safeParse({ enabled: false, dddPrioritario: "79", ...extra }).success;
    expect(ok({})).toBe(true);
    expect(ok({ tipoAlvo: "EXATO", priorizarFrequencia: false, priorizarRecencia: false, maxDestinatarios: 1, cooldownDias: 0 })).toBe(true);
    expect(ok({ tipoAlvo: "COMPATIVEIS", maxDestinatarios: 500, cooldownDias: null })).toBe(true);
    for (const ruim of [{ tipoAlvo: "TODOS" }, { tipoAlvo: 1 }, { priorizarFrequencia: "sim" }, { maxDestinatarios: 0 }, { maxDestinatarios: 501 }, { maxDestinatarios: 1.5 }, { cooldownDias: -1 }, { cooldownDias: 366 }, { cooldownDias: 1.5 }]) {
      expect(ok(ruim), JSON.stringify(ruim)).toBe(false);
    }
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
    expect(configEfetiva(salva({ agendaId: 4 }), { enabled: true, dddPrioritario: "11" })).toEqual(salva({ enabled: true, dddPrioritario: "11", agendaId: 4 }));
    expect(configEfetiva(salva({ agendaId: 4 }), { enabled: false, dddPrioritario: "79", agendaId: null }).agendaId).toBeNull();
    expect(configEfetiva(salva({ agendaId: 4 }), { enabled: true, dddPrioritario: "79", agendaId: 9 }).agendaId).toBe(9);
  });
  it("ligada sem agenda efetiva => erro do campo; desligada ou com agenda => null", () => {
    expect(agendaEfetivaErro(salva({ enabled: true }))).toBe(AGENDA_OBRIGATORIA);
    expect(agendaEfetivaErro(salva({ enabled: true, agendaId: 4 }))).toBeNull();
    expect(agendaEfetivaErro(salva())).toBeNull();
  });
});

describe("configEfetiva: parâmetros da fila", () => {
  it("ausentes mantêm os salvos; presentes substituem (cooldownDias null volta ao do servidor)", () => {
    const atual = salva({ tipoAlvo: "COMPATIVEIS", priorizarFrequencia: false, priorizarRecencia: false, maxDestinatarios: 80, cooldownDias: 14 });
    expect(configEfetiva(atual, { enabled: false, dddPrioritario: "79" })).toEqual({ ...atual });
    const novo = configEfetiva(atual, { enabled: false, dddPrioritario: "79", tipoAlvo: "EXATO", priorizarFrequencia: true, maxDestinatarios: 20, cooldownDias: null });
    expect(novo).toMatchObject({ tipoAlvo: "EXATO", priorizarFrequencia: true, priorizarRecencia: false, maxDestinatarios: 20, cooldownDias: null });
  });
});

describe("changedConvocacaoAutoFields", () => {
  it("devolve só os NOMES dos campos que mudaram (agendaId incluído)", () => {
    expect(changedConvocacaoAutoFields(salva(), salva({ enabled: true }))).toEqual(["enabled"]);
    expect(changedConvocacaoAutoFields(salva({ enabled: true }), salva({ enabled: true, dddPrioritario: "" }))).toEqual(["dddPrioritario"]);
    expect(changedConvocacaoAutoFields(salva(), salva({ agendaId: 3 }))).toEqual(["agendaId"]);
    expect(changedConvocacaoAutoFields(salva({ enabled: true }), salva({ enabled: true }))).toEqual([]);
    expect(changedConvocacaoAutoFields(salva(), salva({ tipoAlvo: "COMPATIVEIS", maxDestinatarios: 10, cooldownDias: 3 }))).toEqual(["tipoAlvo", "maxDestinatarios", "cooldownDias"]);
  });
});
