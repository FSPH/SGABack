/**
 * Parâmetros das faixas de estoque da empresa (hemovida_estoque_param): leitura (semeia os defaults no 1º acesso) e PATCH parcial.
 * O PATCH mescla com o atual, valida a ordem das faixas e grava + audita (UPDATE_STOCK_PARAMS, só id/tipo/nomes dos campos)
 * na mesma transação; depois invalida o cache do estoque da empresa e devolve a linha relida do banco.
 */
import { db } from "../../../platform/db/prisma.ts";
import { PARAM_FIELDS, editableOf, validateParamOrder } from "../domain/estoqueParams.ts";
import type { EstoqueParamDto, ParamUpdate } from "../domain/estoqueParams.ts";
import { getParamByIdPg, queryParamsPg, updateParamPg } from "../infra/hemovida/HemovidaEstoqueParamRepository.ts";
import { invalidateEstoqueCache } from "../infra/hemovida/estoqueQuery.ts";
import type { Actor } from "./captacaoAgendaAdmin.ts";
import { audit } from "./captacaoAudit.ts";
import { CaptacaoError, notFound } from "./captacaoErrors.ts";

const NOT_FOUND = "Parâmetro não encontrado";

export function listEstoqueParams(empresaId: number): Promise<EstoqueParamDto[]> {
  return queryParamsPg(empresaId);
}

export async function updateEstoqueParam(
  empresaId: number,
  id: number,
  patch: Partial<ParamUpdate>,
  actor: Pick<Actor, "userId" | "now">,
): Promise<EstoqueParamDto> {
  const atual = await getParamByIdPg(empresaId, id);
  if (!atual) throw notFound(NOT_FOUND);
  const merged: ParamUpdate = { ...editableOf(atual), ...patch };
  const ordemInvalida = validateParamOrder(merged);
  if (ordemInvalida) throw new CaptacaoError(400, "INVALID_ORDER", ordemInvalida);
  const fields = PARAM_FIELDS.filter((f) => merged[f] !== atual[f]);

  await db().$transaction(async (tx) => {
    if (!(await updateParamPg(empresaId, id, merged, tx))) throw notFound(NOT_FOUND);
    await audit("UPDATE_STOCK_PARAMS", actor.userId, actor.now, [{ details: { paramId: id, tipo: `${atual.grupoabo}${atual.fatorrh}`, fields } }], tx);
  });
  invalidateEstoqueCache(empresaId);

  const relido = await getParamByIdPg(empresaId, id);
  if (!relido) throw notFound(NOT_FOUND);
  return relido;
}
