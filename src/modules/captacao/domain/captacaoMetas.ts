// Metas personalizadas e situações prioritárias da campanha (domínio puro: sem I/O, sem framework). Generalizam
// goalByBloodType/priorityBloodTypes (colunas legadas, mantidas por compat). Os limites espelham os CHECKs da migration
// 20261207000001_captacao_metas_personalizadas.
//
// Modelo: META (nome + tipo LISTA|SIM_NAO) com OPÇÕES (alvo numérico `meta` e flag `prioritaria`); SITUAÇÃO prioritária
// (resposta sempre Sim/Não, com alvo opcional). Ambas podem virar PERGUNTA no agendamento público (`perguntar`).
// Metas são só indicador: nunca bloqueiam agendamento. O JSON público NUNCA leva alvo numérico nem `prioritaria`.
import { z } from "zod";
import { HIDDEN_CHARS_RE } from "./captacaoEmailTemplate.ts";
import { LIMITS, normalizeNameKey } from "./captacao.ts";

export const META_RESPONSE_TYPES = ["LISTA", "SIM_NAO"] as const;
export type MetaResponseType = (typeof META_RESPONSE_TYPES)[number];

export const GOAL_LIMITS = {
  ...LIMITS.campaignGoals,
  opcoesMax: 30,
  metaNome: 60,
  opcaoNome: 60,
  situacaoNome: 80,
  perguntaTexto: 200,
  /** Alvo numérico por opção/situação (1..alvoMax). */
  alvoMax: 100_000,
} as const;

/** Opções fixas de uma meta SIM_NAO, na ordem em que são gravadas. */
export const SIM_NAO_OPTIONS = ["Sim", "Não"] as const;
const SIM_NAO_KEYS = SIM_NAO_OPTIONS.map(normalizeNameKey);

/** Porcentagem inteira arredondada (sem teto); null sem meta positiva. */
export const progressPct = (value: number, goal: number | null | undefined): number | null =>
  goal != null && goal > 0 ? Math.round((value / goal) * 100) : null;

// ─── Entrada (customGoals) ──────────────────────────────────────────────────

export type OpcaoInput = { id?: number | null; nome: string; meta: number | null; prioritaria: boolean };
export type MetaInput = {
  id?: number | null;
  nome: string;
  tipoResposta: MetaResponseType;
  perguntar: boolean;
  perguntaTexto: string | null;
  obrigatoria: boolean;
  opcoes: OpcaoInput[];
};
export type SituacaoInput = { id?: number | null; nome: string; meta: number | null; perguntar: boolean; perguntaTexto: string | null };
/** Lista COMPLETA (replace-all): o que não vem é removido; `id` ausente cria; `id` presente atualiza. A ordem do array é a ordem gravada. */
export type CustomGoalsInput = { metas: MetaInput[]; situacoes: SituacaoInput[] };

const idField = z.number().int().min(1).max(2_147_483_647).nullish();
const visibleText = (max: number) =>
  z
    .string()
    .trim()
    .min(1, "Informe um texto")
    .max(max)
    .refine((v) => !HIDDEN_CHARS_RE.test(v), "Texto contém caracteres invisíveis ou de direção não permitidos");
/** Texto opcional: em branco vira null. */
const optionalQuestion = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? null : v),
  visibleText(GOAL_LIMITS.perguntaTexto).nullish().transform((v) => v ?? null),
);
const alvo = z.number().int().min(1).max(GOAL_LIMITS.alvoMax).nullish().transform((v) => v ?? null);

const OpcaoSchema = z
  .object({ id: idField, nome: visibleText(GOAL_LIMITS.opcaoNome), meta: alvo, prioritaria: z.boolean().default(false) })
  .strict();

const MetaSchema = z
  .object({
    id: idField,
    nome: visibleText(GOAL_LIMITS.metaNome),
    tipoResposta: z.enum(META_RESPONSE_TYPES),
    perguntar: z.boolean().default(false),
    perguntaTexto: optionalQuestion,
    obrigatoria: z.boolean().default(false),
    opcoes: z.array(OpcaoSchema).max(GOAL_LIMITS.opcoesMax).default([]),
  })
  .strict()
  .superRefine((m, ctx) => {
    const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
    if (m.perguntar && !m.perguntaTexto) issue(["perguntaTexto"], "Informe o texto da pergunta");
    if (m.obrigatoria && !m.perguntar) issue(["obrigatoria"], "Só vale se a pergunta for exibida no agendamento");
    const keys = m.opcoes.map((o) => normalizeNameKey(o.nome));
    keys.forEach((k, i) => keys.indexOf(k) !== i && issue(["opcoes", i, "nome"], "Opção repetida"));
    if (m.tipoResposta === "SIM_NAO") {
      const valid = m.opcoes.length === 0 || (m.opcoes.length === 2 && SIM_NAO_KEYS.every((k) => keys.includes(k)));
      if (!valid) issue(["opcoes"], "Meta Sim/Não tem exatamente as opções Sim e Não");
    } else {
      if (m.opcoes.length < 1) issue(["opcoes"], "Informe ao menos uma opção");
      else if (m.perguntar && m.opcoes.length < 2) issue(["opcoes"], "Uma pergunta com lista precisa de ao menos duas opções");
    }
  })
  // SIM_NAO: normaliza para Sim, Não (nomes canônicos, nessa ordem); sem opções enviadas, cria as duas sem alvo.
  .transform((raw): MetaInput => {
    // O tsconfig (strict: false) faz o zod inferir tudo como opcional: o tipo de saída é o explícito (MetaInput).
    const m = raw as MetaInput;
    if (m.tipoResposta !== "SIM_NAO") return m;
    const byKey = new Map(m.opcoes.map((o) => [normalizeNameKey(o.nome), o]));
    return {
      ...m,
      opcoes: SIM_NAO_OPTIONS.map((nome, i) => ({ ...(byKey.get(SIM_NAO_KEYS[i]) ?? { meta: null, prioritaria: false }), nome })),
    };
  });

const SituacaoSchema = z
  .object({
    id: idField,
    nome: visibleText(GOAL_LIMITS.situacaoNome),
    meta: alvo,
    perguntar: z.boolean().default(false),
    perguntaTexto: optionalQuestion,
  })
  .strict()
  .superRefine((s, ctx) => {
    if (s.perguntar && !s.perguntaTexto) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["perguntaTexto"], message: "Informe o texto da pergunta" });
  });

/** Detecta repetição de `id` e de nome (sem acento/caixa) dentro da lista. */
function checkUnique(items: { id?: number | null; nome?: string }[], listName: string, ctx: z.RefinementCtx) {
  const names = items.map((i) => normalizeNameKey(i.nome ?? ""));
  names.forEach((k, i) => names.indexOf(k) !== i && ctx.addIssue({ code: z.ZodIssueCode.custom, path: [listName, i, "nome"], message: "Nome repetido" }));
  const ids = items.map((i) => i.id ?? null);
  ids.forEach((id, i) => id != null && ids.indexOf(id) !== i && ctx.addIssue({ code: z.ZodIssueCode.custom, path: [listName, i, "id"], message: "Id repetido" }));
}

const CustomGoalsObjectSchema = z
  .object({
    metas: z.array(MetaSchema).max(GOAL_LIMITS.metasMax),
    situacoes: z.array(SituacaoSchema).max(GOAL_LIMITS.situacoesMax),
  })
  .strict()
  .superRefine((g, ctx) => {
    checkUnique(g.metas, "metas", ctx);
    checkUnique(g.situacoes, "situacoes", ctx);
    g.metas.forEach((m, i) => {
      const ids = m.opcoes.map((o) => o.id ?? null);
      ids.forEach((id, j) => id != null && ids.indexOf(id) !== j && ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["metas", i, "opcoes", j, "id"], message: "Id repetido" }));
    });
  });

/** Tipado pelo contrato explícito (o zod infere tudo opcional com strict: false). */
export const CustomGoalsSchema = CustomGoalsObjectSchema as unknown as z.ZodType<CustomGoalsInput, z.ZodTypeDef, unknown>;

/** Caminhos (`customGoals.metas.<i>.perguntar` / `customGoals.situacoes.<j>.perguntar`) dos itens que viram pergunta no agendamento público. */
export function questionFieldPaths(goals: CustomGoalsInput): string[] {
  return [
    ...goals.metas.flatMap((m, i) => (m.perguntar ? [`customGoals.metas.${i}.perguntar`] : [])),
    ...goals.situacoes.flatMap((s, j) => (s.perguntar ? [`customGoals.situacoes.${j}.perguntar`] : [])),
  ];
}

// ─── Plano de gravação (replace-all por id) ─────────────────────────────────

export type ExistingOpcao = { id: number; nome: string; meta: number | null; prioritaria: boolean; ordem: number };
export type ExistingMeta = {
  id: number;
  nome: string;
  tipoResposta: string;
  perguntar: boolean;
  perguntaTexto: string | null;
  obrigatoria: boolean;
  ordem: number;
  opcoes: ExistingOpcao[];
};
export type ExistingSituacao = { id: number; nome: string; meta: number | null; perguntar: boolean; perguntaTexto: string | null; ordem: number };

export type MetaPlan = {
  id: number | null;
  data: { nome: string; tipoResposta: MetaResponseType; perguntar: boolean; perguntaTexto: string | null; obrigatoria: boolean; ordem: number };
  opcoes: { id: number | null; data: { nome: string; meta: number | null; prioritaria: boolean; ordem: number } }[];
};
export type SituacaoPlan = { id: number | null; data: { nome: string; meta: number | null; perguntar: boolean; perguntaTexto: string | null; ordem: number } };

export type GoalsPlan = {
  metas: MetaPlan[];
  situacoes: SituacaoPlan[];
  removeMetaIds: number[];
  /** Opções removidas de metas que ficam. (As das metas removidas saem em cascata.) */
  removeOpcaoIds: number[];
  removeSituacaoIds: number[];
  /** O que o service confere contra respostas já registradas ANTES de gravar (histórico nunca é apagado). */
  usage: { opcaoIds: number[]; situacaoIds: number[]; metaIdsTypeChanged: number[] };
};

export type PlanResult = { ok: true; plan: GoalsPlan } | { ok: false; fields: Record<string, string> };

/**
 * Compara a lista enviada com o estado atual da campanha. `id` que não pertence à campanha (ou à meta) => erro por campo
 * (nunca toca linha alheia). Meta SIM_NAO sem `id` nas opções reaproveita as existentes pelo nome (Sim/Não nunca são recriadas).
 */
export function planCustomGoals(existing: { metas: ExistingMeta[]; situacoes: ExistingSituacao[] }, input: CustomGoalsInput): PlanResult {
  const fields: Record<string, string> = {};
  const metaById = new Map(existing.metas.map((m) => [m.id, m]));
  const situacaoById = new Map(existing.situacoes.map((s) => [s.id, s]));
  const keptMetaIds = new Set<number>();
  const keptOpcaoIds = new Set<number>();
  const usage: GoalsPlan["usage"] = { opcaoIds: [], situacaoIds: [], metaIdsTypeChanged: [] };

  const metas = input.metas.map((m, i): MetaPlan => {
    const current = m.id != null ? metaById.get(m.id) : undefined;
    if (m.id != null && !current) fields[`customGoals.metas.${i}.id`] = "Meta não encontrada";
    if (current) {
      keptMetaIds.add(current.id);
      if (current.tipoResposta !== m.tipoResposta) usage.metaIdsTypeChanged.push(current.id);
    }
    const opcoes = m.opcoes.map((o, j) => {
      let id = o.id ?? null;
      if (id == null && current && m.tipoResposta === "SIM_NAO" && current.tipoResposta === "SIM_NAO") {
        id = current.opcoes.find((x) => normalizeNameKey(x.nome) === normalizeNameKey(o.nome))?.id ?? null;
      }
      if (id != null && !current?.opcoes.some((x) => x.id === id)) {
        fields[`customGoals.metas.${i}.opcoes.${j}.id`] = "Opção não encontrada nesta meta";
        id = null;
      }
      if (id != null) keptOpcaoIds.add(id);
      return { id, data: { nome: o.nome, meta: o.meta, prioritaria: o.prioritaria, ordem: j } };
    });
    return {
      id: current?.id ?? null,
      data: { nome: m.nome, tipoResposta: m.tipoResposta, perguntar: m.perguntar, perguntaTexto: m.perguntaTexto, obrigatoria: m.obrigatoria, ordem: i },
      opcoes,
    };
  });

  const situacoes = input.situacoes.map((s, i): SituacaoPlan => {
    const current = s.id != null ? situacaoById.get(s.id) : undefined;
    if (s.id != null && !current) fields[`customGoals.situacoes.${i}.id`] = "Situação não encontrada";
    return { id: current?.id ?? null, data: { nome: s.nome, meta: s.meta, perguntar: s.perguntar, perguntaTexto: s.perguntaTexto, ordem: i } };
  });

  if (Object.keys(fields).length) return { ok: false, fields };

  const removedMetas = existing.metas.filter((m) => !keptMetaIds.has(m.id));
  const removeOpcaoIds = existing.metas.filter((m) => keptMetaIds.has(m.id)).flatMap((m) => m.opcoes.filter((o) => !keptOpcaoIds.has(o.id)).map((o) => o.id));
  const removeSituacaoIds = existing.situacoes.filter((s) => !situacoes.some((p) => p.id === s.id)).map((s) => s.id);
  usage.opcaoIds = [...removeOpcaoIds, ...removedMetas.flatMap((m) => m.opcoes.map((o) => o.id))];
  usage.situacaoIds = removeSituacaoIds;
  return { ok: true, plan: { metas, situacoes, removeMetaIds: removedMetas.map((m) => m.id), removeOpcaoIds, removeSituacaoIds, usage } };
}

// ─── Saída: detalhe (gestão) ────────────────────────────────────────────────

export type MetaOpcaoDto = { id: number; nome: string; meta: number | null; prioritaria: boolean; ordem: number };
export type CampaignMetaDto = {
  id: number;
  nome: string;
  tipoResposta: MetaResponseType;
  perguntar: boolean;
  perguntaTexto: string | null;
  obrigatoria: boolean;
  ordem: number;
  opcoes: MetaOpcaoDto[];
};
export type CampaignSituacaoDto = { id: number; nome: string; meta: number | null; perguntar: boolean; perguntaTexto: string | null; ordem: number };
/** `goals` do detalhe da campanha (gestão): inclui alvo e prioritária. */
export type CampaignGoalsDto = { metas: CampaignMetaDto[]; situacoes: CampaignSituacaoDto[] };

export const EMPTY_GOALS: CampaignGoalsDto = { metas: [], situacoes: [] };

export function toGoalsDto(rows: { metas: ExistingMeta[]; situacoes: ExistingSituacao[] }): CampaignGoalsDto {
  return {
    metas: rows.metas.map((m) => ({
      id: m.id,
      nome: m.nome,
      tipoResposta: m.tipoResposta as MetaResponseType,
      perguntar: m.perguntar,
      perguntaTexto: m.perguntaTexto,
      obrigatoria: m.obrigatoria,
      ordem: m.ordem,
      opcoes: m.opcoes.map((o) => ({ id: o.id, nome: o.nome, meta: o.meta, prioritaria: o.prioritaria, ordem: o.ordem })),
    })),
    situacoes: rows.situacoes.map((s) => ({ id: s.id, nome: s.nome, meta: s.meta, perguntar: s.perguntar, perguntaTexto: s.perguntaTexto, ordem: s.ordem })),
  };
}

// ─── Saída: progresso (agregado, sem dado pessoal) ──────────────────────────

/**
 * k-anonimato do realizado (LGPD): com poucos comparecidos, uma contagem por opção/situação identifica pessoas (ex.: "1 doador O-
 * com situação X"). Abaixo de K_ANONYMITY o número NÃO sai do back: `realizado` = null e `suppressed: true` (o front mostra "<5").
 * Suprime-se (1) TODA a campanha quando o total de COMPARECEU é < K_ANONYMITY e (2) cada célula (opção, situação, "sem meta" e
 * "sem resposta") cuja contagem esteja entre 1 e K_ANONYMITY - 1. Zero não é suprimido (não identifica ninguém).
 * Limite conhecido: não há supressão complementar (diferença entre o total e as demais células ainda permite deduzir uma célula
 * suprimida quando todas as outras aparecem); o alvo é impedir a exibição direta de contagens pequenas.
 */
export const K_ANONYMITY = 5;

/** A contagem deve ser escondida? (campanha pequena OU célula entre 1 e K-1). */
const isSuppressed = (count: number, attended: number): boolean => attended < K_ANONYMITY || (count > 0 && count < K_ANONYMITY);

/** `realizado`/`pct` null quando `suppressed` (k-anonimato); `meta` (alvo) nunca é suprimido: não é dado de doador. */
export type OpcaoProgress = { id: number; nome: string; realizado: number | null; meta: number | null; pct: number | null; prioritaria: boolean; suppressed: boolean };
export type MetaProgress = {
  id: number;
  nome: string;
  opcoes: OpcaoProgress[];
  /** Soma do realizado das opções SEM alvo (`meta` null); `realizado` null quando `suppressed`. */
  semMeta: { opcoes: number; realizado: number | null; suppressed: boolean };
  /** Comparecidos que não responderam esta meta (pergunta oculta, opcional ou resposta anterior à meta); null = suprimido (k-anonimato). */
  semResposta: number | null;
};
export type SituacaoProgress = { id: number; nome: string; realizado: number | null; meta: number | null; pct: number | null; suppressed: boolean };
export type GoalsProgress = { metas: MetaProgress[]; situacoes: SituacaoProgress[] };

/** Contagens de COMPARECEU por opção e por situação (ids -> quantidade; vivas + agregadas dos já anonimizados). */
export type GoalsCounts = { byOpcao: ReadonlyMap<number, number>; bySituacao: ReadonlyMap<number, number> };

export function goalsProgress(goals: CampaignGoalsDto, attended: number, counts: GoalsCounts): GoalsProgress {
  const cell = (raw: number, meta: number | null) => {
    const suppressed = isSuppressed(raw, attended);
    return { realizado: suppressed ? null : raw, pct: suppressed ? null : progressPct(raw, meta), suppressed };
  };
  return {
    metas: goals.metas.map((m) => {
      const raw = m.opcoes.map((o) => counts.byOpcao.get(o.id) ?? 0);
      const opcoes = m.opcoes.map((o, i): OpcaoProgress => ({ id: o.id, nome: o.nome, ...cell(raw[i], o.meta), meta: o.meta, prioritaria: o.prioritaria }));
      const answered = raw.reduce((sum, n) => sum + n, 0);
      const noGoal = raw.reduce((sum, n, i) => (m.opcoes[i].meta == null ? sum + n : sum), 0);
      const semResposta = Math.max(0, attended - answered);
      return {
        id: m.id,
        nome: m.nome,
        opcoes,
        semMeta: {
          opcoes: m.opcoes.filter((o) => o.meta == null).length,
          realizado: isSuppressed(noGoal, attended) ? null : noGoal,
          suppressed: isSuppressed(noGoal, attended),
        },
        semResposta: isSuppressed(semResposta, attended) ? null : semResposta,
      };
    }),
    situacoes: goals.situacoes.map((s) => ({ id: s.id, nome: s.nome, ...cell(counts.bySituacao.get(s.id) ?? 0, s.meta), meta: s.meta })),
  };
}

// ─── Público: perguntas e respostas ─────────────────────────────────────────

/** Perguntas servidas no JSON público (whitelist: nada de alvo numérico, `prioritaria` ou perguntas ocultas). */
export type PublicCampaignQuestions = {
  metas: { id: number; text: string; type: MetaResponseType; required: boolean; options: { id: number; label: string }[] }[];
  situacoes: { id: number; text: string }[];
};

type AskableGoals = {
  metas: { id: number; tipoResposta: string; perguntar: boolean; perguntaTexto: string | null; obrigatoria: boolean; opcoes: { id: number; nome: string }[] }[];
  situacoes: { id: number; perguntar: boolean; perguntaTexto: string | null }[];
};

/** Só o que tem `perguntar` e texto; null se não há nenhuma pergunta (o front não mostra a seção). Ordem: metas, depois situações. */
export function publicCampaignQuestions(goals: AskableGoals): PublicCampaignQuestions | null {
  const metas = goals.metas
    .filter((m) => m.perguntar && m.perguntaTexto)
    .map((m) => ({
      id: m.id,
      text: m.perguntaTexto!,
      type: m.tipoResposta as MetaResponseType,
      required: m.obrigatoria,
      options: m.opcoes.map((o) => ({ id: o.id, label: o.nome })),
    }));
  const situacoes = goals.situacoes.filter((s) => s.perguntar && s.perguntaTexto).map((s) => ({ id: s.id, text: s.perguntaTexto! }));
  return metas.length || situacoes.length ? { metas, situacoes } : null;
}

export type CampaignAnswers = { metas?: Record<string, number>; situacoes?: Record<string, boolean> };

export type ValidatedCampaignAnswers =
  | { ok: true; metas: { metaId: number; opcaoId: number }[]; situacaoIds: number[] }
  | { ok: false; fields: Record<string, string> };

/**
 * Valida as respostas contra as perguntas EXIBIDAS (as ocultas e as de outra campanha contam como inexistentes: sem pista do
 * que há por trás). Opção precisa ser da meta; meta obrigatória precisa de resposta; situação `true` vira linha, `false` não grava.
 */
export function validateCampaignAnswers(questions: PublicCampaignQuestions | null, answers: CampaignAnswers | undefined): ValidatedCampaignAnswers {
  const fields: Record<string, string> = {};
  const metaAnswers = answers?.metas ?? {};
  const situacaoAnswers = answers?.situacoes ?? {};
  const metaQuestions = new Map((questions?.metas ?? []).map((m) => [String(m.id), m]));
  const situacaoQuestions = new Set((questions?.situacoes ?? []).map((s) => String(s.id)));
  const metas: { metaId: number; opcaoId: number }[] = [];
  const situacaoIds: number[] = [];

  for (const [key, opcaoId] of Object.entries(metaAnswers)) {
    const q = metaQuestions.get(key);
    if (!q) fields[`campaign_meta_${key}`] = "Pergunta inválida";
    else if (!q.options.some((o) => o.id === opcaoId)) fields[`campaign_meta_${key}`] = "Opção inválida";
    else metas.push({ metaId: q.id, opcaoId });
  }
  for (const q of metaQuestions.values()) {
    if (q.required && !(String(q.id) in metaAnswers)) fields[`campaign_meta_${q.id}`] = "Resposta obrigatória";
  }
  for (const [key, marked] of Object.entries(situacaoAnswers)) {
    if (!situacaoQuestions.has(key)) fields[`campaign_situacao_${key}`] = "Pergunta inválida";
    else if (marked) situacaoIds.push(Number(key));
  }
  return Object.keys(fields).length ? { ok: false, fields } : { ok: true, metas, situacaoIds };
}
