import { describe, it, expect } from "vitest";
import {
  validateAnswers,
  ruleMatches,
  isIneligible,
  triageAlerts,
  checkEligibility,
  DEFAULT_ALERT_TEXT,
  type EligibilityQuestion,
  type EligibilityRule,
} from "./captacaoEligibility.ts";

const opts = (...values: string[]) => values.map((value) => ({ value }));

const questions: EligibilityQuestion[] = [
  { id: 1, key: "tatuagem", type: "BOOLEAN", required: true },
  { id: 2, key: "peso", type: "NUMBER", required: true },
  { id: 3, key: "sexo", type: "SINGLE_CHOICE", required: true, opcoes: opts("F", "M") },
  { id: 4, key: "sintomas", type: "MULTI_CHOICE", required: false, opcoes: opts("febre", "tosse", "nenhum") },
  { id: 5, key: "obs", type: "TEXT", required: false },
];

const valid = { tatuagem: false, peso: 70, sexo: "F", sintomas: ["nenhum"], obs: "  ok  " };

describe("validateAnswers", () => {
  it("aceita respostas válidas e normaliza (trim de texto, dedup de múltipla escolha)", () => {
    const r = validateAnswers(questions, { ...valid, sintomas: ["tosse", "tosse", "febre"] });
    expect(r.ok).toBe(true);
    if (r.ok !== true) return;
    expect(r.answers).toEqual([
      { perguntaId: 1, key: "tatuagem", value: false },
      { perguntaId: 2, key: "peso", value: 70 },
      { perguntaId: 3, key: "sexo", value: "F" },
      { perguntaId: 4, key: "sintomas", value: ["tosse", "febre"] },
      { perguntaId: 5, key: "obs", value: "ok" },
    ]);
  });

  it("exige as obrigatórias e ignora opcionais vazias (null, '', [])", () => {
    const r = validateAnswers(questions, { sintomas: [], obs: "   " });
    expect(r).toEqual({
      ok: false,
      fields: {
        "answers.tatuagem": "Resposta obrigatória",
        "answers.peso": "Resposta obrigatória",
        "answers.sexo": "Resposta obrigatória",
      },
    });
    const ok = validateAnswers(questions, { tatuagem: true, peso: 60, sexo: "M", sintomas: null, obs: "" });
    expect(ok.ok).toBe(true);
    if (ok.ok === true) expect(ok.answers.map((a) => a.key)).toEqual(["tatuagem", "peso", "sexo"]);
  });

  it("rejeita tipos errados", () => {
    const r = validateAnswers(questions, { tatuagem: "sim", peso: "70", sexo: 1, sintomas: "febre", obs: 5 });
    expect(r.ok).toBe(false);
    if (r.ok !== false) return;
    expect(r.fields).toEqual({
      "answers.tatuagem": "Resposta deve ser sim/não",
      "answers.peso": "Resposta deve ser numérica",
      "answers.sexo": "Opção inválida",
      "answers.sintomas": "Selecione opções válidas",
      "answers.obs": "Resposta deve ser texto",
    });
  });

  it("rejeita NaN/Infinity em NUMBER", () => {
    for (const peso of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const r = validateAnswers(questions, { ...valid, peso });
      expect(r.ok).toBe(false);
    }
  });

  it("rejeita resposta fora das opções (única e múltipla)", () => {
    const r = validateAnswers(questions, { ...valid, sexo: "X", sintomas: ["febre", "dor"] });
    expect(r).toEqual({ ok: false, fields: { "answers.sexo": "Opção inválida", "answers.sintomas": "Opção inválida" } });
  });

  it("rejeita item não-texto na múltipla escolha", () => {
    const r = validateAnswers(questions, { ...valid, sintomas: ["febre", 1] });
    expect(r.ok).toBe(false);
  });

  it("rejeita pergunta desconhecida (não aceita dado não pedido)", () => {
    const r = validateAnswers(questions, { ...valid, extra: "x" });
    expect(r).toEqual({ ok: false, fields: { "answers.extra": "Pergunta desconhecida" } });
  });

  it("rejeita texto acima do limite e tipo de pergunta desconhecido", () => {
    const long = validateAnswers(questions, { ...valid, obs: "a".repeat(501) });
    expect(long).toEqual({ ok: false, fields: { "answers.obs": "Resposta muito longa" } });
    const weird = validateAnswers([{ id: 9, key: "x", type: "DATE", required: true }], { x: "2026-01-01" });
    expect(weird).toEqual({ ok: false, fields: { "answers.x": "Tipo de pergunta não suportado" } });
  });

  it("aceita answers indefinido quando não há obrigatórias", () => {
    const r = validateAnswers([{ id: 5, key: "obs", type: "TEXT", required: false }], undefined);
    expect(r).toEqual({ ok: true, answers: [] });
  });
});

describe("ruleMatches", () => {
  it("EQ / NEQ em escalares (texto sem diferenciar caixa/espaços)", () => {
    expect(ruleMatches(true, "EQ", true)).toBe(true);
    expect(ruleMatches(false, "EQ", true)).toBe(false);
    expect(ruleMatches(" Sim ", "EQ", "sim")).toBe(true);
    expect(ruleMatches("F", "NEQ", "M")).toBe(true);
    expect(ruleMatches("F", "NEQ", "F")).toBe(false);
  });

  it("IN em escalares exige lista", () => {
    expect(ruleMatches("b", "IN", ["a", "b"])).toBe(true);
    expect(ruleMatches("c", "IN", ["a", "b"])).toBe(false);
    expect(ruleMatches(3, "IN", [1, 2, 3])).toBe(true);
    expect(ruleMatches("a", "IN", "a")).toBe(false);
  });

  it("GT/GTE/LT/LTE só para números, com bordas", () => {
    expect(ruleMatches(50, "LT", 50)).toBe(false);
    expect(ruleMatches(49.9, "LT", 50)).toBe(true);
    expect(ruleMatches(50, "LTE", 50)).toBe(true);
    expect(ruleMatches(50, "GT", 50)).toBe(false);
    expect(ruleMatches(51, "GT", 50)).toBe(true);
    expect(ruleMatches(50, "GTE", 50)).toBe(true);
    expect(ruleMatches(49, "GTE", 50)).toBe(false);
    expect(ruleMatches(51, "LTE", 50)).toBe(false);
    expect(ruleMatches("60", "GT", 50)).toBe(false);
    expect(ruleMatches(60, "GT", "50")).toBe(false);
  });

  it("múltipla escolha: EQ contém, NEQ não contém, IN contém algum; outros não casam", () => {
    expect(ruleMatches(["febre", "tosse"], "EQ", "febre")).toBe(true);
    expect(ruleMatches(["tosse"], "EQ", "febre")).toBe(false);
    expect(ruleMatches(["tosse"], "NEQ", "febre")).toBe(true);
    expect(ruleMatches(["febre"], "NEQ", "febre")).toBe(false);
    expect(ruleMatches(["tosse"], "IN", ["febre", "tosse"])).toBe(true);
    expect(ruleMatches(["nenhum"], "IN", ["febre", "tosse"])).toBe(false);
    expect(ruleMatches(["nenhum"], "IN", "nenhum")).toBe(false);
    expect(ruleMatches(["1"], "GT", 0)).toBe(false);
  });

  it("operador desconhecido nunca casa", () => {
    expect(ruleMatches(1, "LIKE", 1)).toBe(false);
  });
});

describe("isIneligible / checkEligibility", () => {
  const regras: EligibilityRule[] = [
    { perguntaId: 1, operator: "EQ", value: true },
    { perguntaId: 2, operator: "LT", value: 50 },
    { perguntaId: 4, operator: "IN", value: ["febre", "tosse"] },
  ];
  const q = { perguntas: questions, regras };

  it("elegível devolve respostas normalizadas", () => {
    const r = checkEligibility(q, valid);
    expect(r.status).toBe("eligible");
    if (r.status === "eligible") expect(r.answers).toHaveLength(5);
  });

  it("qualquer regra casada torna inelegível, sem dizer qual", () => {
    expect(checkEligibility(q, { ...valid, tatuagem: true })).toEqual({ status: "ineligible" });
    expect(checkEligibility(q, { ...valid, peso: 49 })).toEqual({ status: "ineligible" });
    expect(checkEligibility(q, { ...valid, sintomas: ["tosse"] })).toEqual({ status: "ineligible" });
  });

  it("regra com ação ALERT não torna inelegível: agenda e devolve o texto do alerta", () => {
    const withAlert = {
      perguntas: questions,
      regras: [
        ...regras,
        { perguntaId: 2, operator: "LT", value: 60, action: "ALERT", description: "Peso abaixo de 60 kg: avaliar" },
        { perguntaId: 1, operator: "EQ", value: true, action: "ALERT" },
      ],
    };
    // peso 55: casa só o alerta de peso (a regra de inelegibilidade exige < 50); tatuagem=false não casa o alerta sem texto
    const r = checkEligibility(withAlert, { ...valid, peso: 55 });
    expect(r.status).toBe("eligible");
    if (r.status === "eligible") expect(r.alerts).toEqual(["Peso abaixo de 60 kg: avaliar"]);
    // regra de inelegibilidade continua barrando (e prevalece sobre o alerta)
    expect(checkEligibility(withAlert, { ...valid, peso: 49 })).toEqual({ status: "ineligible" });
  });

  it("triageAlerts: sem descrição usa o texto padrão, sem repetir; INELIGIBLE (ou sem action) nunca vira alerta", () => {
    const answers = [{ perguntaId: 1, key: "tatuagem", value: true as const }];
    const rules: EligibilityRule[] = [
      { perguntaId: 1, operator: "EQ", value: true, action: "ALERT" },
      { perguntaId: 1, operator: "EQ", value: true, action: "ALERT", description: "  " },
      { perguntaId: 1, operator: "EQ", value: true, action: "INELIGIBLE", description: "x" },
      { perguntaId: 1, operator: "EQ", value: true, description: "y" },
    ];
    expect(triageAlerts(rules, answers)).toEqual([DEFAULT_ALERT_TEXT]);
    expect(isIneligible(rules.slice(0, 2), answers)).toBe(false);
    expect(isIneligible(rules.slice(2), answers)).toBe(true);
  });

  it("validação vem antes das regras (inválido não é avaliado)", () => {
    const r = checkEligibility(q, { ...valid, tatuagem: true, sexo: "X" });
    expect(r).toEqual({ status: "invalid", fields: { "answers.sexo": "Opção inválida" } });
  });

  it("pergunta opcional não respondida não dispara regra", () => {
    const semSintomas = { ...valid, sintomas: undefined };
    expect(isIneligible([{ perguntaId: 4, operator: "NEQ", value: "nenhum" }], [])).toBe(false);
    expect(checkEligibility({ perguntas: questions, regras: [{ perguntaId: 4, operator: "NEQ", value: "nenhum" }] }, semSintomas).status).toBe("eligible");
  });

  it("sem questionário publicado: elegível, mas respostas extras são rejeitadas", () => {
    expect(checkEligibility(null, {})).toEqual({ status: "eligible", answers: [], alerts: [] });
    expect(checkEligibility(null, undefined)).toEqual({ status: "eligible", answers: [], alerts: [] });
    expect(checkEligibility(null, { x: 1 })).toEqual({ status: "invalid", fields: { "answers.x": "Pergunta desconhecida" } });
  });
});
