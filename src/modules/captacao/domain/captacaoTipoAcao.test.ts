import { describe, it, expect } from "vitest";
import { normalizeNameKey } from "./captacao.ts";
import { CAMPAIGN_ACTION_TYPES } from "./captacaoCampanha.ts";
import { normalizePartnerName } from "./captacaoParceiro.ts";
import { ActionTypeInputSchema, ActionTypeUpdateSchema, actionTypeKeyForLegacyCode, legacyActionTypeCode, normalizeActionTypeName } from "./captacaoTipoAcao.ts";

describe("normalização do nome (chave de unicidade)", () => {
  it("uma só fonte para parceiros e tipos de ação: sem acento, minúsculas, espaços colapsados", () => {
    expect(normalizePartnerName).toBe(normalizeNameKey);
    expect(normalizeActionTypeName).toBe(normalizeNameKey);
    expect(normalizeActionTypeName("  Ação   EXTERNA / Móvel ")).toBe("acao externa / movel");
    expect(normalizeActionTypeName("Mutirão")).toBe(normalizeActionTypeName("mutirao"));
  });
});

describe("código legado gravado em action_type", () => {
  it("os 7 nomes semeados voltam ao seu código; qualquer outro nome => OUTRO", () => {
    const seeds: Record<string, string> = {
      "Ação externa / móvel": "COLETA_EXTERNA_MOVEL",
      Mutirão: "MUTIRAO",
      "Campanha online": "CAMPANHA_ONLINE",
      "Fixa na unidade": "FIXA_NO_HEMOCENTRO",
      "Estoque crítico": "ESTOQUE_CRITICO",
      "Data comemorativa": "DATA_COMEMORATIVA",
      Outro: "OUTRO",
    };
    for (const [nome, codigo] of Object.entries(seeds)) expect(legacyActionTypeCode(normalizeActionTypeName(nome))).toBe(codigo);
    expect(new Set(Object.values(seeds))).toEqual(new Set(CAMPAIGN_ACTION_TYPES));
    expect(legacyActionTypeCode(normalizeActionTypeName("Feira de saúde"))).toBe("OUTRO");
    // o inverso (seed de desenvolvimento) fecha o ciclo para os 7 códigos
    for (const codigo of CAMPAIGN_ACTION_TYPES) expect(legacyActionTypeCode(actionTypeKeyForLegacyCode(codigo))).toBe(codigo);
  });
});

describe("schemas", () => {
  it("entrada: nome aparado/colapsado, ativo padrão true, descrição em branco => null, .strict", () => {
    expect(ActionTypeInputSchema.parse({ nome: "  Feira   de saúde " })).toEqual({ nome: "Feira de saúde", ativo: true });
    expect(ActionTypeInputSchema.parse({ nome: "Ok", descricao: "  " }).descricao).toBeNull();
    for (const bad of [{}, { nome: "a" }, { nome: "x".repeat(61) }, { nome: "Ok", id: 1 }, { nome: "Ok", descricao: "x".repeat(301) }, { nome: "Ok", ativo: 1 }]) {
      expect(ActionTypeInputSchema.safeParse(bad).success, JSON.stringify(bad).slice(0, 30)).toBe(false);
    }
  });

  it("atualização parcial: {} válido; campos conferem; desconhecido recusado", () => {
    expect(ActionTypeUpdateSchema.parse({})).toEqual({});
    expect(ActionTypeUpdateSchema.parse({ ativo: false, descricao: null })).toEqual({ ativo: false, descricao: null });
    expect(ActionTypeUpdateSchema.safeParse({ nome: "a" }).success).toBe(false);
    expect(ActionTypeUpdateSchema.safeParse({ nomeKey: "x" }).success).toBe(false);
  });
});
