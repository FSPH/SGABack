import { describe, it, expect } from "vitest";
import {
  CustomGoalsSchema,
  GOAL_LIMITS,
  K_ANONYMITY,
  goalsProgress,
  planCustomGoals,
  progressPct,
  publicCampaignQuestions,
  questionFieldPaths,
  toGoalsDto,
  validateCampaignAnswers,
  type CustomGoalsInput,
  type ExistingMeta,
  type ExistingSituacao,
} from "./captacaoMetas.ts";
import { CampaignInputSchema } from "./captacaoCampanha.ts";

const parse = (v: unknown) => CustomGoalsSchema.safeParse(v);
const errPaths = (v: unknown) => {
  const r = parse(v);
  return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
};
const ok = (v: unknown): CustomGoalsInput => {
  const r = parse(v);
  if (!r.success) throw new Error(JSON.stringify(r.error.issues));
  return r.data;
};
const lista = (over: Record<string, unknown> = {}) => ({
  nome: "Tipo sanguíneo",
  tipoResposta: "LISTA",
  opcoes: [{ nome: "O-", meta: 50, prioritaria: true }, { nome: "A+" }],
  ...over,
});

describe("CustomGoalsSchema", () => {
  it("lista completa válida: aplica defaults (perguntar/obrigatoria false, meta null, prioritaria false)", () => {
    const g = ok({ metas: [lista()], situacoes: [{ nome: "Primeira doação" }] });
    expect(g.metas[0]).toMatchObject({ perguntar: false, perguntaTexto: null, obrigatoria: false });
    expect(g.metas[0].opcoes).toEqual([
      { nome: "O-", meta: 50, prioritaria: true },
      { nome: "A+", meta: null, prioritaria: false },
    ]);
    expect(g.situacoes[0]).toEqual({ nome: "Primeira doação", meta: null, perguntar: false, perguntaTexto: null });
  });

  it("metas e situacoes são obrigatórias (replace-all: ausência não apaga por engano) e campo desconhecido é recusado", () => {
    expect(parse({ metas: [] }).success).toBe(false);
    expect(parse({ situacoes: [] }).success).toBe(false);
    expect(parse({ metas: [], situacoes: [], x: 1 }).success).toBe(false);
    expect(errPaths({ metas: [{ ...lista(), prioritariaGlobal: true }], situacoes: [] })).toContain("metas.0");
    expect(parse({ metas: [], situacoes: [] }).success).toBe(true);
  });

  it("limites: 10 metas, 30 opções por meta, 10 situações, nomes e texto da pergunta", () => {
    const meta = (i: number) => lista({ nome: `Meta ${i}` });
    expect(parse({ metas: Array.from({ length: GOAL_LIMITS.metasMax }, (_, i) => meta(i)), situacoes: [] }).success).toBe(true);
    expect(parse({ metas: Array.from({ length: GOAL_LIMITS.metasMax + 1 }, (_, i) => meta(i)), situacoes: [] }).success).toBe(false);
    const opcoes = (n: number) => Array.from({ length: n }, (_, i) => ({ nome: `Opção ${i}` }));
    expect(parse({ metas: [lista({ opcoes: opcoes(30) })], situacoes: [] }).success).toBe(true);
    expect(parse({ metas: [lista({ opcoes: opcoes(31) })], situacoes: [] }).success).toBe(false);
    const sit = (i: number) => ({ nome: `Sit ${i}` });
    expect(parse({ metas: [], situacoes: Array.from({ length: 10 }, (_, i) => sit(i)) }).success).toBe(true);
    expect(parse({ metas: [], situacoes: Array.from({ length: 11 }, (_, i) => sit(i)) }).success).toBe(false);
    expect(parse({ metas: [lista({ nome: "x".repeat(61) })], situacoes: [] }).success).toBe(false);
    expect(parse({ metas: [lista({ opcoes: [{ nome: "x".repeat(61) }] })], situacoes: [] }).success).toBe(false);
    expect(parse({ metas: [], situacoes: [{ nome: "x".repeat(81) }] }).success).toBe(false);
    expect(parse({ metas: [], situacoes: [{ nome: "x".repeat(80) }] }).success).toBe(true);
    expect(parse({ metas: [lista({ perguntar: true, perguntaTexto: "x".repeat(201) })], situacoes: [] }).success).toBe(false);
  });

  it("alvo numérico 1..100000 (0, negativo, decimal e acima do teto são recusados)", () => {
    const withMeta = (meta: unknown) => parse({ metas: [lista({ opcoes: [{ nome: "A", meta }] })], situacoes: [] }).success;
    expect(withMeta(1)).toBe(true);
    expect(withMeta(100000)).toBe(true);
    expect(withMeta(null)).toBe(true);
    for (const bad of [0, -1, 1.5, 100001, "5"]) expect(withMeta(bad), String(bad)).toBe(false);
    expect(parse({ metas: [], situacoes: [{ nome: "S", meta: 0 }] }).success).toBe(false);
    expect(parse({ metas: [], situacoes: [{ nome: "S", meta: 100000 }] }).success).toBe(true);
  });

  it("nome repetido (sem acento/caixa) em metas, opções e situações; id repetido", () => {
    expect(errPaths({ metas: [lista(), lista({ nome: "TIPO SANGUINEO" })], situacoes: [] })).toContain("metas.1.nome");
    expect(errPaths({ metas: [lista({ opcoes: [{ nome: "Ação" }, { nome: "acao" }] })], situacoes: [] })).toContain("metas.0.opcoes.1.nome");
    expect(errPaths({ metas: [], situacoes: [{ nome: "Gestante" }, { nome: "gestante" }] })).toContain("situacoes.1.nome");
    expect(errPaths({ metas: [lista({ id: 3 }), lista({ id: 3, nome: "Outra" })], situacoes: [] })).toContain("metas.1.id");
    expect(errPaths({ metas: [lista({ opcoes: [{ id: 5, nome: "A" }, { id: 5, nome: "B" }] })], situacoes: [] })).toContain("metas.0.opcoes.1.id");
    expect(errPaths({ metas: [], situacoes: [{ id: 2, nome: "A" }, { id: 2, nome: "B" }] })).toContain("situacoes.1.id");
  });

  it("perguntar exige texto; texto em branco vira null; obrigatória só com pergunta exibida", () => {
    expect(errPaths({ metas: [lista({ perguntar: true })], situacoes: [] })).toContain("metas.0.perguntaTexto");
    expect(errPaths({ metas: [lista({ perguntar: true, perguntaTexto: "   " })], situacoes: [] })).toContain("metas.0.perguntaTexto");
    expect(errPaths({ metas: [lista({ obrigatoria: true })], situacoes: [] })).toContain("metas.0.obrigatoria");
    expect(errPaths({ metas: [], situacoes: [{ nome: "S", perguntar: true }] })).toContain("situacoes.0.perguntaTexto");
    expect(ok({ metas: [lista({ perguntaTexto: "  " })], situacoes: [] }).metas[0].perguntaTexto).toBeNull();
    expect(ok({ metas: [lista({ perguntar: true, perguntaTexto: " Qual seu tipo? ", obrigatoria: true })], situacoes: [] }).metas[0]).toMatchObject({
      perguntar: true,
      perguntaTexto: "Qual seu tipo?",
      obrigatoria: true,
    });
  });

  it("texto com caracteres invisíveis/bidi é recusado (nome e pergunta)", () => {
    expect(parse({ metas: [lista({ nome: "Tipo‮sanguíneo" })], situacoes: [] }).success).toBe(false);
    expect(parse({ metas: [lista({ perguntar: true, perguntaTexto: "Oi​" })], situacoes: [] }).success).toBe(false);
  });

  it("LISTA: ao menos uma opção; com pergunta exibida, ao menos duas", () => {
    expect(errPaths({ metas: [lista({ opcoes: [] })], situacoes: [] })).toContain("metas.0.opcoes");
    expect(errPaths({ metas: [lista({ opcoes: [{ nome: "A" }], perguntar: true, perguntaTexto: "Qual?" })], situacoes: [] })).toContain("metas.0.opcoes");
    expect(parse({ metas: [lista({ opcoes: [{ nome: "A" }] })], situacoes: [] }).success).toBe(true);
  });

  it("SIM_NAO: força exatamente Sim e Não (nessa ordem, nomes canônicos); sem opções cria as duas; outras opções são recusadas", () => {
    const sn = (opcoes?: unknown) => ({ nome: "Primeira vez", tipoResposta: "SIM_NAO", ...(opcoes === undefined ? {} : { opcoes }) });
    expect(ok({ metas: [sn()], situacoes: [] }).metas[0].opcoes).toEqual([
      { nome: "Sim", meta: null, prioritaria: false },
      { nome: "Não", meta: null, prioritaria: false },
    ]);
    // ordem invertida, caixa e acento livres: normaliza e preserva alvo/prioridade/id de cada uma
    expect(ok({ metas: [sn([{ id: 9, nome: "NAO", meta: 10 }, { id: 8, nome: "sim", prioritaria: true }])], situacoes: [] }).metas[0].opcoes).toEqual([
      { id: 8, nome: "Sim", meta: null, prioritaria: true },
      { id: 9, nome: "Não", meta: 10, prioritaria: false },
    ]);
    for (const bad of [[{ nome: "Sim" }], [{ nome: "Sim" }, { nome: "Talvez" }], [{ nome: "Sim" }, { nome: "Não" }, { nome: "Outro" }]]) {
      expect(errPaths({ metas: [sn(bad)], situacoes: [] }), JSON.stringify(bad)).toContain("metas.0.opcoes");
    }
  });

  it("entra no corpo da campanha (POST) como customGoals opcional", () => {
    const base = { name: "Camp", slug: "camp", campaignCode: "CAMP-1", actionTypeId: 1, startsOn: "2026-11-01", endsOn: "2026-11-30", unitId: 1, serviceId: 1, locationType: "UNIDADE_FIXA", goalDonors: 10 };
    expect(CampaignInputSchema.safeParse(base).success).toBe(true);
    expect(CampaignInputSchema.safeParse({ ...base, customGoals: { metas: [], situacoes: [] } }).success).toBe(true);
    expect(CampaignInputSchema.safeParse({ ...base, customGoals: { metas: [{ nome: "" }], situacoes: [] } }).success).toBe(false);
  });
});

const opc = (id: number, nome: string, over: Record<string, unknown> = {}) => ({ id, nome, meta: null, prioritaria: false, ordem: id, ...over });
const existingMeta = (over: Partial<ExistingMeta> = {}): ExistingMeta => ({
  id: 1,
  nome: "Tipo sanguíneo",
  tipoResposta: "LISTA",
  perguntar: false,
  perguntaTexto: null,
  obrigatoria: false,
  ordem: 0,
  opcoes: [opc(10, "O-"), opc(11, "A+")],
  ...over,
});
const existingSit = (over: Partial<ExistingSituacao> = {}): ExistingSituacao => ({ id: 5, nome: "Gestante", meta: null, perguntar: false, perguntaTexto: null, ordem: 0, ...over });

describe("planCustomGoals (replace-all por id)", () => {
  const existing = { metas: [existingMeta()], situacoes: [existingSit()] };

  it("sem id cria; com id atualiza; o que não vem é removido; a ordem do array vira `ordem`", () => {
    const input = ok({
      metas: [
        { nome: "Nova", tipoResposta: "LISTA", opcoes: [{ nome: "X" }] },
        { id: 1, nome: "Tipo", tipoResposta: "LISTA", opcoes: [{ id: 11, nome: "A+", meta: 20 }, { nome: "B+" }] },
      ],
      situacoes: [{ nome: "Nova situação" }],
    });
    const r = planCustomGoals(existing, input);
    expect(r.ok).toBe(true);
    if (r.ok === false) return;
    expect(r.plan.metas.map((m) => [m.id, m.data.ordem, m.data.nome])).toEqual([[null, 0, "Nova"], [1, 1, "Tipo"]]);
    expect(r.plan.metas[1].opcoes.map((o) => [o.id, o.data.ordem])).toEqual([[11, 0], [null, 1]]);
    expect(r.plan.removeOpcaoIds).toEqual([10]);
    expect(r.plan.removeMetaIds).toEqual([]);
    expect(r.plan.removeSituacaoIds).toEqual([5]);
    expect(r.plan.usage).toEqual({ opcaoIds: [10], situacaoIds: [5], metaIdsTypeChanged: [] });
  });

  it("meta removida: as opções dela entram na checagem de respostas (saem em cascata)", () => {
    const r = planCustomGoals(existing, ok({ metas: [], situacoes: [existingSit()].map((s) => ({ id: s.id, nome: s.nome })) }));
    if (r.ok === false) throw new Error("plan");
    expect(r.plan.removeMetaIds).toEqual([1]);
    expect(r.plan.removeOpcaoIds).toEqual([]);
    expect(r.plan.usage.opcaoIds.sort()).toEqual([10, 11]);
    expect(r.plan.usage.situacaoIds).toEqual([]);
  });

  it("trocar o tipo de uma meta existente entra em usage.metaIdsTypeChanged", () => {
    const r = planCustomGoals(existing, ok({ metas: [{ id: 1, nome: "Tipo sanguíneo", tipoResposta: "SIM_NAO" }], situacoes: [{ id: 5, nome: "Gestante" }] }));
    if (r.ok === false) throw new Error("plan");
    expect(r.plan.usage.metaIdsTypeChanged).toEqual([1]);
  });

  it("id de meta/opção/situação que não pertence à campanha => erro por campo (nunca toca linha alheia)", () => {
    const r = planCustomGoals(existing, ok({
      metas: [{ id: 99, nome: "Alheia", tipoResposta: "LISTA", opcoes: [{ nome: "A" }] }, { id: 1, nome: "T", tipoResposta: "LISTA", opcoes: [{ id: 777, nome: "Z" }] }],
      situacoes: [{ id: 1234, nome: "S" }],
    }));
    expect(r).toEqual({
      ok: false,
      fields: {
        "customGoals.metas.0.id": "Meta não encontrada",
        "customGoals.metas.1.opcoes.0.id": "Opção não encontrada nesta meta",
        "customGoals.situacoes.0.id": "Situação não encontrada",
      },
    });
  });

  it("opção de OUTRA meta da mesma campanha também é recusada (id só vale dentro da própria meta)", () => {
    const two = { metas: [existingMeta(), existingMeta({ id: 2, nome: "Outra", opcoes: [opc(20, "Z")] })], situacoes: [] };
    const r = planCustomGoals(two, ok({
      metas: [{ id: 1, nome: "Tipo sanguíneo", tipoResposta: "LISTA", opcoes: [{ id: 20, nome: "Z" }] }, { id: 2, nome: "Outra", tipoResposta: "LISTA", opcoes: [{ id: 20, nome: "Z" }] }],
      situacoes: [],
    }));
    expect(r.ok).toBe(false);
  });

  it("SIM_NAO sem ids nas opções reaproveita as existentes pelo nome (Sim/Não nunca são recriadas)", () => {
    const sn = existingMeta({ id: 3, nome: "Primeira vez", tipoResposta: "SIM_NAO", opcoes: [opc(30, "Sim"), opc(31, "Não")] });
    const r = planCustomGoals({ metas: [sn], situacoes: [] }, ok({ metas: [{ id: 3, nome: "Primeira vez", tipoResposta: "SIM_NAO" }], situacoes: [] }));
    if (r.ok === false) throw new Error("plan");
    expect(r.plan.metas[0].opcoes.map((o) => o.id)).toEqual([30, 31]);
    expect(r.plan.removeOpcaoIds).toEqual([]);
  });

  it("estado vazio + lista vazia = plano vazio", () => {
    const r = planCustomGoals({ metas: [], situacoes: [] }, { metas: [], situacoes: [] });
    expect(r).toMatchObject({ ok: true, plan: { metas: [], situacoes: [], removeMetaIds: [], removeOpcaoIds: [], removeSituacaoIds: [] } });
  });
});

describe("toGoalsDto e progresso (só agregados)", () => {
  const rows = {
    metas: [
      existingMeta({ opcoes: [opc(10, "O-", { meta: 10, prioritaria: true }), opc(11, "A+"), opc(12, "B+", { meta: 4 })] }),
      existingMeta({ id: 2, nome: "Primeira vez", tipoResposta: "SIM_NAO", opcoes: [opc(20, "Sim", { meta: 3 }), opc(21, "Não")] }),
    ],
    situacoes: [existingSit({ meta: 2 }), existingSit({ id: 6, nome: "Estudante" })],
  };

  it("DTO da gestão leva alvo e prioritária", () => {
    const dto = toGoalsDto(rows);
    expect(dto.metas[0].opcoes[0]).toEqual({ id: 10, nome: "O-", meta: 10, prioritaria: true, ordem: 10 });
    expect(dto.situacoes[0]).toEqual({ id: 5, nome: "Gestante", meta: 2, perguntar: false, perguntaTexto: null, ordem: 0 });
  });

  it("realizado, pct (sem teto), prioritaria, semMeta e semResposta; células de 1 a 4 saem suprimidas (k-anonimato)", () => {
    const p = goalsProgress(toGoalsDto(rows), 20, {
      byOpcao: new Map([[10, 15], [11, 3], [12, 1], [20, 6]]),
      bySituacao: new Map([[5, 1]]),
    });
    expect(p.metas[0].opcoes).toEqual([
      { id: 10, nome: "O-", realizado: 15, meta: 10, pct: 150, prioritaria: true, suppressed: false },
      { id: 11, nome: "A+", realizado: null, meta: null, pct: null, prioritaria: false, suppressed: true },
      { id: 12, nome: "B+", realizado: null, meta: 4, pct: null, prioritaria: false, suppressed: true },
    ]);
    // semMeta = só A+ (3): suprimido; semResposta = 20 - 19 = 1: suprimido
    expect(p.metas[0].semMeta).toEqual({ opcoes: 1, realizado: null, suppressed: true });
    expect(p.metas[0].semResposta).toBeNull();
    expect(p.metas[1].opcoes[0]).toMatchObject({ realizado: 6, pct: 200, suppressed: false });
    expect(p.metas[1].opcoes[1]).toMatchObject({ realizado: 0, pct: null, suppressed: false }); // zero não identifica ninguém
    expect(p.metas[1].semResposta).toBe(14);
    expect(p.situacoes).toEqual([
      { id: 5, nome: "Gestante", realizado: null, meta: 2, pct: null, suppressed: true },
      { id: 6, nome: "Estudante", realizado: 0, meta: null, pct: null, suppressed: false },
    ]);
  });

  it("fronteira do k-anonimato: 4 suprime, 5 aparece, 0 aparece; o alvo (meta) nunca é suprimido", () => {
    expect(K_ANONYMITY).toBe(5);
    const at = (n: number) => goalsProgress(toGoalsDto(rows), 50, { byOpcao: new Map([[10, n]]), bySituacao: new Map([[5, n]]) });
    expect(at(4).metas[0].opcoes[0]).toMatchObject({ realizado: null, pct: null, suppressed: true, meta: 10 });
    expect(at(5).metas[0].opcoes[0]).toMatchObject({ realizado: 5, pct: 50, suppressed: false });
    expect(at(0).metas[0].opcoes[0]).toMatchObject({ realizado: 0, suppressed: false });
    expect(at(4).situacoes[0]).toMatchObject({ realizado: null, suppressed: true, meta: 2 });
    expect(at(5).situacoes[0]).toMatchObject({ realizado: 5, pct: 250, suppressed: false });
  });

  it("campanha com menos de 5 comparecidos: TUDO suprimido (inclusive zeros, semMeta e semResposta); com 5 já aparece", () => {
    const counts = { byOpcao: new Map([[10, 2], [20, 1]]), bySituacao: new Map([[5, 1]]) };
    const small = goalsProgress(toGoalsDto(rows), 4, counts);
    for (const m of small.metas) {
      expect(m.opcoes.every((o) => o.realizado === null && o.pct === null && o.suppressed)).toBe(true);
      expect(m.semMeta).toMatchObject({ realizado: null, suppressed: true });
      expect(m.semResposta).toBeNull();
    }
    expect(small.situacoes.every((s) => s.realizado === null && s.suppressed)).toBe(true);
    const empty = goalsProgress(toGoalsDto(rows), 0, { byOpcao: new Map(), bySituacao: new Map() });
    expect(empty.metas[0].opcoes.every((o) => o.suppressed && o.realizado === null)).toBe(true);
    const enough = goalsProgress(toGoalsDto(rows), 5, { byOpcao: new Map([[10, 5]]), bySituacao: new Map() });
    expect(enough.metas[0].opcoes[0]).toMatchObject({ realizado: 5, suppressed: false });
    expect(enough.metas[0].opcoes[1]).toMatchObject({ realizado: 0, suppressed: false });
  });

  it("semResposta nunca é negativa (mais respostas que comparecidos, p.ex. dado antigo)", () => {
    const p = goalsProgress(toGoalsDto(rows), 5, { byOpcao: new Map([[10, 7]]), bySituacao: new Map() });
    expect(p.metas[0].semResposta).toBe(0);
  });

  it("progressPct: null sem meta positiva", () => {
    expect(progressPct(5, null)).toBeNull();
    expect(progressPct(5, 0)).toBeNull();
    expect(progressPct(1, 3)).toBe(33);
  });
});

describe("questionFieldPaths", () => {
  it("lista os caminhos das metas e situações com perguntar=true (para o 400 por campo do consentimento de saúde)", () => {
    const g = ok({
      metas: [
        { nome: "A", tipoResposta: "LISTA", perguntar: true, perguntaTexto: "Q?", opcoes: [{ nome: "x" }, { nome: "y" }] },
        { nome: "B", tipoResposta: "SIM_NAO", perguntar: false },
      ],
      situacoes: [{ nome: "S1" }, { nome: "S2", perguntar: true, perguntaTexto: "Q2?" }],
    });
    expect(questionFieldPaths(g)).toEqual(["customGoals.metas.0.perguntar", "customGoals.situacoes.1.perguntar"]);
    expect(questionFieldPaths({ metas: [], situacoes: [] })).toEqual([]);
  });
});

describe("perguntas públicas (whitelist) e validação das respostas", () => {
  const goals = {
    metas: [
      { id: 1, tipoResposta: "LISTA", perguntar: true, perguntaTexto: "Qual seu tipo?", obrigatoria: true, opcoes: [{ id: 10, nome: "O-" }, { id: 11, nome: "A+" }] },
      { id: 2, tipoResposta: "SIM_NAO", perguntar: false, perguntaTexto: "Oculta", obrigatoria: false, opcoes: [{ id: 20, nome: "Sim" }, { id: 21, nome: "Não" }] },
      { id: 3, tipoResposta: "SIM_NAO", perguntar: true, perguntaTexto: "Primeira vez?", obrigatoria: false, opcoes: [{ id: 30, nome: "Sim" }, { id: 31, nome: "Não" }] },
    ],
    situacoes: [
      { id: 5, perguntar: true, perguntaTexto: "Está gestante?" },
      { id: 6, perguntar: false, perguntaTexto: "Oculta" },
    ],
  };
  const q = publicCampaignQuestions(goals);

  it("só o que tem `perguntar`: texto, tipo, obrigatoriedade e opções (id + rótulo); metas antes das situações", () => {
    expect(q).toEqual({
      metas: [
        { id: 1, text: "Qual seu tipo?", type: "LISTA", required: true, options: [{ id: 10, label: "O-" }, { id: 11, label: "A+" }] },
        { id: 3, text: "Primeira vez?", type: "SIM_NAO", required: false, options: [{ id: 30, label: "Sim" }, { id: 31, label: "Não" }] },
      ],
      situacoes: [{ id: 5, text: "Está gestante?" }],
    });
  });

  it("nunca expõe alvo numérico nem prioritária, mesmo que a origem traga", () => {
    const withSecrets = publicCampaignQuestions({
      ...goals,
      metas: goals.metas.map((m) => ({ ...m, opcoes: m.opcoes.map((o) => ({ ...o, meta: 500, prioritaria: true })) })),
      situacoes: goals.situacoes.map((s) => ({ ...s, meta: 77 })),
    } as never);
    const json = JSON.stringify(withSecrets);
    expect(json).not.toMatch(/prioritaria|"meta"|500|77/);
    expect(Object.keys(withSecrets!.metas[0].options[0]).sort()).toEqual(["id", "label"]);
  });

  it("sem pergunta exibida => null; perguntar sem texto não é servido", () => {
    expect(publicCampaignQuestions({ metas: [], situacoes: [] })).toBeNull();
    expect(publicCampaignQuestions({ metas: [{ ...goals.metas[0], perguntaTexto: null }], situacoes: [] })).toBeNull();
  });

  it("respostas válidas viram opção por meta e situações marcadas (false não grava)", () => {
    expect(validateCampaignAnswers(q, { metas: { "1": 10, "3": 31 }, situacoes: { "5": true } })).toEqual({
      ok: true,
      metas: [{ metaId: 1, opcaoId: 10 }, { metaId: 3, opcaoId: 31 }],
      situacaoIds: [5],
    });
    expect(validateCampaignAnswers(q, { metas: { "1": 11 }, situacoes: { "5": false } })).toEqual({ ok: true, metas: [{ metaId: 1, opcaoId: 11 }], situacaoIds: [] });
  });

  it("meta obrigatória sem resposta, opção de outra meta, meta/situação oculta ou inexistente => erro por campo", () => {
    expect(validateCampaignAnswers(q, undefined)).toEqual({ ok: false, fields: { campaign_meta_1: "Resposta obrigatória" } });
    expect(validateCampaignAnswers(q, { metas: { "1": 30 } })).toEqual({ ok: false, fields: { campaign_meta_1: "Opção inválida" } });
    expect(validateCampaignAnswers(q, { metas: { "1": 10, "2": 20 }, situacoes: { "6": true, "99": true } })).toEqual({
      ok: false,
      fields: { campaign_meta_2: "Pergunta inválida", campaign_situacao_6: "Pergunta inválida", campaign_situacao_99: "Pergunta inválida" },
    });
  });

  it("sem perguntas na campanha: resposta vazia passa; qualquer resposta é 'Pergunta inválida'", () => {
    expect(validateCampaignAnswers(null, undefined)).toEqual({ ok: true, metas: [], situacaoIds: [] });
    expect(validateCampaignAnswers(null, { metas: {}, situacoes: {} })).toEqual({ ok: true, metas: [], situacaoIds: [] });
    expect(validateCampaignAnswers(null, { metas: { "1": 1 } })).toMatchObject({ ok: false });
  });
});
