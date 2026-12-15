/**
 * Questionário de elegibilidade (funções puras, sem I/O).
 * 1) validateAnswers: tipo, obrigatoriedade e opções de cada resposta; rejeita chaves desconhecidas.
 * 2) evaluateRules: regra casada = inelegível (ação INELIGIBLE, padrão) ou alerta para a equipe (ação ALERT; não barra
 *    o agendamento). As regras nunca saem daqui para a API pública.
 * Os tipos de entrada batem com as linhas do Prisma (pergunta com `opcoes`, regra com `perguntaId`).
 */
import { DEFAULT_RULE_ACTION, LIMITS, type QuestionType, type RuleAction, type RuleOperator } from "../domain/captacao.ts";

export type EligibilityQuestion = {
  id: number;
  key: string;
  type: QuestionType | string;
  required: boolean;
  opcoes?: { value: string }[];
};

export type EligibilityRule = {
  id?: number;
  perguntaId: number;
  operator: RuleOperator | string;
  value: unknown;
  /** Ausente = INELIGIBLE (regras gravadas antes da ação existir). */
  action?: RuleAction | string;
  /** Texto interno da regra; vira o texto do alerta quando a ação é ALERT. */
  description?: string | null;
};

export type NormalizedAnswer = string | number | boolean | string[];

export type ValidatedAnswer = { perguntaId: number; key: string; value: NormalizedAnswer };

export type AnswersValidation =
  | { ok: true; answers: ValidatedAnswer[] }
  | { ok: false; fields: Record<string, string> };

export type EligibilityResult =
  | { status: "invalid"; fields: Record<string, string> }
  | { status: "ineligible" }
  | { status: "eligible"; answers: ValidatedAnswer[]; alerts: string[] };

const isEmpty = (v: unknown) =>
  v === undefined || v === null || (typeof v === "string" && v.trim() === "") || (Array.isArray(v) && v.length === 0);

/** Valida e normaliza uma resposta. Devolve a mensagem de erro (string) ou o valor normalizado. */
function normalizeAnswer(q: EligibilityQuestion, raw: unknown): { error: string } | { value: NormalizedAnswer } {
  const options = new Set((q.opcoes ?? []).map((o) => o.value));
  switch (q.type) {
    case "BOOLEAN":
      return typeof raw === "boolean" ? { value: raw } : { error: "Resposta deve ser sim/não" };
    case "NUMBER":
      return typeof raw === "number" && Number.isFinite(raw) ? { value: raw } : { error: "Resposta deve ser numérica" };
    case "TEXT": {
      if (typeof raw !== "string") return { error: "Resposta deve ser texto" };
      const text = raw.trim();
      return text.length > LIMITS.textAnswerMax ? { error: "Resposta muito longa" } : { value: text };
    }
    case "SINGLE_CHOICE":
      return typeof raw === "string" && options.has(raw) ? { value: raw } : { error: "Opção inválida" };
    case "MULTI_CHOICE": {
      if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string")) return { error: "Selecione opções válidas" };
      const unique = [...new Set(raw as string[])];
      return unique.every((v) => options.has(v)) ? { value: unique } : { error: "Opção inválida" };
    }
    default:
      return { error: "Tipo de pergunta não suportado" };
  }
}

export function validateAnswers(questions: EligibilityQuestion[], rawAnswers: Record<string, unknown> | undefined): AnswersValidation {
  const fields: Record<string, string> = {};
  const answers: ValidatedAnswer[] = [];
  const known = new Set(questions.map((q) => q.key));

  for (const key of Object.keys(rawAnswers ?? {})) {
    if (!known.has(key)) fields[`answers.${key}`] = "Pergunta desconhecida";
  }

  for (const q of questions) {
    const raw = rawAnswers?.[q.key];
    if (isEmpty(raw)) {
      if (q.required) fields[`answers.${q.key}`] = "Resposta obrigatória";
      continue;
    }
    const result = normalizeAnswer(q, raw);
    if ("error" in result) fields[`answers.${q.key}`] = result.error;
    else answers.push({ perguntaId: q.id, key: q.key, value: result.value });
  }

  return Object.keys(fields).length ? { ok: false, fields } : { ok: true, answers };
}

const norm = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : v);

/** A resposta casa com a regra? (regra casada = inelegível). Regra malformada nunca casa. */
export function ruleMatches(answer: NormalizedAnswer, operator: string, expected: unknown): boolean {
  if (Array.isArray(answer)) {
    // Múltipla escolha: EQ = contém; NEQ = não contém; IN = contém algum.
    const selected = new Set(answer.map(norm));
    if (operator === "EQ") return selected.has(norm(expected));
    if (operator === "NEQ") return !selected.has(norm(expected));
    if (operator === "IN") return Array.isArray(expected) && expected.some((e) => selected.has(norm(e)));
    return false;
  }

  const a = norm(answer);
  switch (operator) {
    case "EQ":
      return a === norm(expected);
    case "NEQ":
      return a !== norm(expected);
    case "IN":
      return Array.isArray(expected) && expected.map(norm).includes(a);
    case "GT":
    case "GTE":
    case "LT":
    case "LTE": {
      if (typeof a !== "number" || typeof expected !== "number") return false;
      if (operator === "GT") return a > expected;
      if (operator === "GTE") return a >= expected;
      if (operator === "LT") return a < expected;
      return a <= expected;
    }
    default:
      return false;
  }
}

const actionOf = (r: EligibilityRule) => (r.action ?? DEFAULT_RULE_ACTION) as string;

/** Regras (da ação pedida) que casam com as respostas. Pergunta opcional não respondida não dispara regra. */
function matchingRules(rules: EligibilityRule[], answers: ValidatedAnswer[], action: RuleAction): EligibilityRule[] {
  const byQuestion = new Map(answers.map((a) => [a.perguntaId, a.value]));
  return rules.filter((r) => actionOf(r) === action && byQuestion.has(r.perguntaId) && ruleMatches(byQuestion.get(r.perguntaId)!, r.operator, r.value));
}

/** true se alguma regra de inelegibilidade casar (regras de alerta não tornam ninguém inelegível). */
export function isIneligible(rules: EligibilityRule[], answers: ValidatedAnswer[]): boolean {
  return matchingRules(rules, answers, "INELIGIBLE").length > 0;
}

export const DEFAULT_ALERT_TEXT = "Alerta de triagem";

/** Textos (sem repetição) dos alertas disparados por regras com ação ALERT; sem descrição usa o texto padrão. */
export function triageAlerts(rules: EligibilityRule[], answers: ValidatedAnswer[]): string[] {
  const texts = matchingRules(rules, answers, "ALERT").map((r) => r.description?.trim() || DEFAULT_ALERT_TEXT);
  return [...new Set(texts)];
}

/** Validação + avaliação. Inelegível não devolve qual regra casou (não vaza critério); alertas só voltam em elegível. */
export function checkEligibility(
  questionnaire: { perguntas: EligibilityQuestion[]; regras: EligibilityRule[] } | null,
  rawAnswers: Record<string, unknown> | undefined,
): EligibilityResult {
  if (!questionnaire) {
    const extra = Object.keys(rawAnswers ?? {});
    if (extra.length) return { status: "invalid", fields: Object.fromEntries(extra.map((k) => [`answers.${k}`, "Pergunta desconhecida"])) };
    return { status: "eligible", answers: [], alerts: [] };
  }
  const validation = validateAnswers(questionnaire.perguntas, rawAnswers);
  if (validation.ok === false) return { status: "invalid", fields: validation.fields };
  if (isIneligible(questionnaire.regras, validation.answers)) return { status: "ineligible" };
  return { status: "eligible", answers: validation.answers, alerts: triageAlerts(questionnaire.regras, validation.answers) };
}
