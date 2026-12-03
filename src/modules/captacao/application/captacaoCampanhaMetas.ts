/**
 * Metas personalizadas e situações prioritárias da campanha (casos de uso; regras puras em domain/captacaoMetas).
 *
 * - Replace-all por id, na MESMA transação do POST/PUT da campanha (campanha travada FOR UPDATE): cria, atualiza e remove.
 * - HISTÓRICO nunca é reescrito nem apagado: remover opção/meta/situação que já tem resposta registrada, ou trocar o tipo de
 *   uma meta com respostas, é 409 CUSTOM_GOALS_IN_USE (com os ids). Para parar de perguntar, desligue `perguntar`. Renomear
 *   ou mudar alvo/prioridade é livre (são rótulos de indicador, não o dado do doador).
 * - Auditoria UPDATE_CAMPAIGN_GOALS: ids, contagens e o sha256 (hex) dos textos de pergunta ALTERADOS (`questionChanges`: de/para),
 *   nunca nome nem o texto da pergunta.
 * - CONSENTIMENTO DE SAÚDE: pergunta de campanha (`perguntar: true`) coleta dado sensível (tipo sanguíneo, situação de saúde), então
 *   só pode ser salva com o consentimento global de saúde VIGENTE (400 por campo, `customGoals.metas.<i>.perguntar`). O formulário
 *   público passa a exigir `healthConsent` quando há pergunta (captacaoBooking). Meta `obrigatoria` continua permitida (decisão de
 *   produto), mas o front deve sempre oferecer "Prefiro não informar" nas perguntas não obrigatórias; a resposta é opcional por padrão.
 * - Realizado: contagem viva + contadores agregados dos agendamentos já anonimizados, com k-anonimato (domain K_ANONYMITY).
 * - Público: só as perguntas com `perguntar` (publicCampaignQuestions faz a whitelist); respostas gravadas no agendamento
 *   (captacao_agendamento_metas), sem dado pessoal.
 */
import { CaptacaoCampanhaMetaModel, type CampaignGoalsRows } from "../infra/CaptacaoCampanhaMeta.ts";
import type { Client } from "../infra/CaptacaoAgenda.ts";
import {
  goalsProgress,
  planCustomGoals,
  publicCampaignQuestions,
  questionFieldPaths,
  toGoalsDto,
  type CampaignGoalsDto,
  type CustomGoalsInput,
  type GoalsPlan,
  type GoalsProgress,
  type PublicCampaignQuestions,
} from "../domain/captacaoMetas.ts";
import { audit } from "./captacaoAudit.ts";
import { noticeSha256 } from "./captacaoConsent.ts";
import type { GlobalConsent } from "./captacaoConsentGlobal.ts";
import { CaptacaoError, prismaCode, validationError } from "./captacaoErrors.ts";

export const CUSTOM_GOALS_IN_USE = (blocked: { metaOpcaoIds: number[]; situacaoIds: number[]; metaIds: number[] }) =>
  new CaptacaoError(
    409,
    "CUSTOM_GOALS_IN_USE",
    "Há respostas de agendamentos registradas: não é possível remover essa opção, meta ou situação (nem trocar o tipo da meta). Deixe de perguntar em vez de remover",
    { customGoals: "Há respostas registradas" },
    blocked,
  );

const CUSTOM_GOALS_NAME_CONFLICT = () =>
  new CaptacaoError(409, "CUSTOM_GOALS_NAME_CONFLICT", "Nome de opção já usado nesta meta (troque os nomes em duas etapas)", { customGoals: "Nome repetido" });

export const HEALTH_CONSENT_REQUIRED_FOR_QUESTIONS =
  "Perguntas da campanha exigem o consentimento de dados de saúde global vigente (Admin > Configurações)";

/** Há texto de saúde vigente? (mesma noção de consentTextErrors: texto não vazio). */
const hasHealthConsent = (consent: Pick<GlobalConsent, "healthConsentText">) => Boolean(consent.healthConsentText?.trim());

/**
 * Perguntas da campanha que o público pode ver/responder: SÓ com o texto de saúde vigente (fail-closed: se o texto foi removido
 * depois de ligar a pergunta, ela deixa de ser servida em vez de coletar dado de saúde sem consentimento). Fonte única do
 * `requiresHealthConsent` do agendamento: há questionário OU há pergunta de campanha servida.
 */
export function askablePublicQuestions(
  questions: PublicCampaignQuestions | null,
  consent: Pick<GlobalConsent, "healthConsentText">,
): PublicCampaignQuestions | null {
  return questions && hasHealthConsent(consent) ? questions : null;
}

/** `customGoals` pede alguma pergunta no agendamento? (o chamador então trava/lê o consentimento global ANTES da campanha.) */
export const goalsAskQuestions = (goals: CustomGoalsInput | undefined): boolean => Boolean(goals && questionFieldPaths(goals).length > 0);

/** Mudanças de texto de pergunta como sha256 de/para (nunca o texto): vai para a auditoria. `id` null = item novo. */
function questionChanges(existing: CampaignGoalsRows, plan: GoalsPlan) {
  const sha = (text: string | null) => (text == null ? null : noticeSha256(text));
  const changes: { target: "META" | "SITUACAO"; id: number | null; fromSha256: string | null; toSha256: string | null }[] = [];
  const diff = (target: "META" | "SITUACAO", id: number | null, before: string | null, after: string | null) => {
    if (before !== after) changes.push({ target, id, fromSha256: sha(before), toSha256: sha(after) });
  };
  for (const m of plan.metas) diff("META", m.id, existing.metas.find((x) => x.id === m.id)?.perguntaTexto ?? null, m.data.perguntaTexto);
  for (const s of plan.situacoes) diff("SITUACAO", s.id, existing.situacoes.find((x) => x.id === s.id)?.perguntaTexto ?? null, s.data.perguntaTexto);
  return changes;
}

/**
 * Aplica `customGoals` (lista completa) à campanha, dentro de `tx` (campanha já travada). Validação por campo (400), consentimento de
 * saúde para perguntas (400), uso por respostas/contadores (409), gravação e auditoria, tudo na mesma transação.
 * `consent` = global lido pelo chamador sob o lock do head (ordem head -> campanha); obrigatório quando `goalsAskQuestions`.
 */
export async function applyCustomGoals(
  tx: Client,
  campaignId: number,
  goals: CustomGoalsInput,
  userId: number | null,
  now: Date,
  consent: Pick<GlobalConsent, "healthConsentText"> | null,
): Promise<void> {
  const existing = await CaptacaoCampanhaMetaModel.load(campaignId, tx);
  const planned = planCustomGoals(existing, goals);
  if (planned.ok === false) throw validationError(planned.fields);
  const { plan } = planned;
  const asked = questionFieldPaths(goals);
  if (asked.length && !(consent && hasHealthConsent(consent))) {
    throw validationError(Object.fromEntries(asked.map((path) => [path, HEALTH_CONSENT_REQUIRED_FOR_QUESTIONS])));
  }
  const answered = await CaptacaoCampanhaMetaModel.answered(plan.usage, tx);
  if (answered.opcaoIds.length || answered.situacaoIds.length || answered.metaIds.length) {
    throw CUSTOM_GOALS_IN_USE({ metaOpcaoIds: answered.opcaoIds, situacaoIds: answered.situacaoIds, metaIds: answered.metaIds });
  }
  let applied;
  try {
    applied = await CaptacaoCampanhaMetaModel.apply(tx, campaignId, plan);
  } catch (err) {
    if (prismaCode(err) === "P2002") throw CUSTOM_GOALS_NAME_CONFLICT();
    throw err;
  }
  await audit("UPDATE_CAMPAIGN_GOALS", userId, now, [{ details: { campaignId, ...applied, questionChanges: questionChanges(existing, plan) } }], tx);
}

/** Metas, situações e o realizado (COMPARECEU) da campanha para o detalhe da gestão. `attended` = comparecidos da campanha. */
export async function loadGoalsView(campaignId: number, attended: number): Promise<{ goals: CampaignGoalsDto; goalsProgress: GoalsProgress }> {
  const [rows, counts] = await Promise.all([CaptacaoCampanhaMetaModel.load(campaignId), CaptacaoCampanhaMetaModel.counts(campaignId)]);
  const goals = toGoalsDto(rows);
  return { goals, goalsProgress: goalsProgress(goals, attended, counts) };
}

/** Perguntas da campanha exibidas no agendamento público (whitelist; null = nenhuma). */
export async function loadPublicCampaignQuestions(campaignId: number | null | undefined, client?: Client): Promise<PublicCampaignQuestions | null> {
  if (campaignId == null) return null;
  const rows: CampaignGoalsRows = await CaptacaoCampanhaMetaModel.load(campaignId, client);
  return publicCampaignQuestions(rows);
}
