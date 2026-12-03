/**
 * Metas personalizadas e situações prioritárias da campanha (casos de uso; regras puras em domain/captacaoMetas).
 *
 * - Replace-all por id, na MESMA transação do POST/PUT da campanha (campanha travada FOR UPDATE): cria, atualiza e remove.
 * - HISTÓRICO nunca é reescrito nem apagado: remover opção/meta/situação que já tem resposta registrada, ou trocar o tipo de
 *   uma meta com respostas, é 409 CUSTOM_GOALS_IN_USE (com os ids). Para parar de perguntar, desligue `perguntar`. Renomear
 *   ou mudar alvo/prioridade é livre (são rótulos de indicador, não o dado do doador).
 * - Auditoria UPDATE_CAMPAIGN_GOALS: só ids e contagens, nunca nome nem texto de pergunta.
 * - Público: só as perguntas com `perguntar` (publicCampaignQuestions faz a whitelist); respostas gravadas no agendamento
 *   (captacao_agendamento_metas), sem dado pessoal.
 */
import { CaptacaoCampanhaMetaModel, type CampaignGoalsRows } from "../infra/CaptacaoCampanhaMeta.ts";
import type { Client } from "../infra/CaptacaoAgenda.ts";
import {
  goalsProgress,
  planCustomGoals,
  publicCampaignQuestions,
  toGoalsDto,
  type CampaignGoalsDto,
  type CustomGoalsInput,
  type GoalsProgress,
  type PublicCampaignQuestions,
} from "../domain/captacaoMetas.ts";
import { audit } from "./captacaoAudit.ts";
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

/**
 * Aplica `customGoals` (lista completa) à campanha, dentro de `tx` (campanha já travada). Validação por campo (400), uso por
 * respostas (409), gravação e auditoria, tudo na mesma transação.
 */
export async function applyCustomGoals(tx: Client, campaignId: number, goals: CustomGoalsInput, userId: number | null, now: Date): Promise<void> {
  const planned = planCustomGoals(await CaptacaoCampanhaMetaModel.load(campaignId, tx), goals);
  if (planned.ok === false) throw validationError(planned.fields);
  const { plan } = planned;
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
  await audit("UPDATE_CAMPAIGN_GOALS", userId, now, [{ details: { campaignId, ...applied } }], tx);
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
