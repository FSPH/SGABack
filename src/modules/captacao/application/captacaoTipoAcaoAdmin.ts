/**
 * Regras de negócio dos Tipos de Ação da Captação (só gestão). O tipo é um cadastro INTERNO e editável; a campanha aponta para
 * ele por `actionTypeId` (FK RESTRICT) e ele NUNCA aparece na rota pública.
 *
 * - Authz em duas camadas: o guard por nível da rota e `assertManagement` aqui (o atendimento nunca chega).
 * - Unicidade: o nome pela chave normalizada (`nomeKey`). O 409 ACTION_TYPE_CONFLICT devolve o tipo que já existe (`existing`);
 *   o UNIQUE do banco é a rede contra corrida.
 * - Excluir: só sem campanhas; com campanhas 409 TYPE_IN_USE (o caminho é inativar). Inativo não pode ser escolhido em campanha
 *   nova (captacaoCampanhaAdmin), mas a campanha que já o usa segue editável.
 * - Auditoria (só ids, mesma transação, fail-closed): CREATE/UPDATE/SET_ACTIVE/DELETE_ACTION_TYPE. `UPDATE_ACTION_TYPE` registra
 *   só os NOMES dos campos enviados, nunca o texto.
 */
import type { Prisma } from "@prisma/client";
import { db } from "../../../platform/db/prisma.ts";
import { CaptacaoTipoAcaoModel, type ActionTypeRow } from "../infra/CaptacaoTipoAcao.ts";
import {
  ActionTypeInputSchema,
  ActionTypeUpdateSchema,
  normalizeActionTypeName,
  type ActionTypeDeleteResponse,
  type ActionTypeDto,
  type ActionTypeListResponse,
} from "../domain/captacaoTipoAcao.ts";
import { assertManagement, type Actor } from "./captacaoAgendaAdmin.ts";
import { audit } from "./captacaoAudit.ts";
import { CaptacaoError, notFound, parseOrThrow, prismaCode } from "./captacaoErrors.ts";

const TYPE_NOT_FOUND = "Tipo de ação não encontrado";

export function toActionTypeDto(t: ActionTypeRow): ActionTypeDto {
  return {
    id: t.id,
    nome: t.nome,
    descricao: t.descricao,
    ativo: t.ativo,
    campaignCount: t._count?.campanhas ?? 0,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
  };
}

const ACTION_TYPE_CONFLICT = (existing: ActionTypeRow) =>
  new CaptacaoError(409, "ACTION_TYPE_CONFLICT", "Já existe um tipo de ação com este nome", { nome: "Já existe um tipo de ação com este nome" }, { existing: toActionTypeDto(existing) });

const TYPE_IN_USE = (campaignCount: number) =>
  new CaptacaoError(409, "TYPE_IN_USE", "Há campanhas usando este tipo de ação; inative-o em vez de excluir", undefined, { campaignCount });

/** 409 se o nome (chave normalizada) já pertence a OUTRO tipo. */
async function assertUnique(tx: Prisma.TransactionClient, nomeKey: string, exceptId: number | null) {
  const byName = await CaptacaoTipoAcaoModel.findByNameKey(nomeKey, tx);
  if (byName && byName.id !== exceptId) throw ACTION_TYPE_CONFLICT(byName);
}

/** Corrida pega pelo UNIQUE: o existente é relido para o 409. */
async function mapUnique(err: unknown, nomeKey: string | undefined): Promise<never> {
  if (prismaCode(err) !== "P2002") throw err;
  const existing = nomeKey ? await CaptacaoTipoAcaoModel.findByNameKey(nomeKey) : null;
  if (!existing) throw err;
  throw ACTION_TYPE_CONFLICT(existing);
}

async function requireType(id: number, tx?: Prisma.TransactionClient): Promise<ActionTypeRow> {
  const row = await CaptacaoTipoAcaoModel.findById(id, tx);
  if (!row) throw notFound(TYPE_NOT_FOUND);
  return row;
}

// ─── Casos de uso ───────────────────────────────────────────────────────────

export async function listActionTypes(actor: Actor): Promise<ActionTypeListResponse> {
  assertManagement(actor);
  const { items, total } = await CaptacaoTipoAcaoModel.list();
  return { items: items.map(toActionTypeDto), total };
}

export async function createActionType(body: unknown, actor: Actor): Promise<ActionTypeDto> {
  assertManagement(actor);
  const input = parseOrThrow(ActionTypeInputSchema, body);
  const nomeKey = normalizeActionTypeName(input.nome);
  try {
    const created = await db().$transaction(async (tx) => {
      await assertUnique(tx, nomeKey, null);
      const row = await CaptacaoTipoAcaoModel.create({ ...input, nomeKey } as Prisma.CaptacaoTipoAcaoUncheckedCreateInput, tx);
      await audit("CREATE_ACTION_TYPE", actor.userId, actor.now, [{ details: { actionTypeId: row.id } }], tx);
      return row;
    });
    return toActionTypeDto(created);
  } catch (err) {
    return mapUnique(err, nomeKey);
  }
}

/** Atualização parcial. `ativo` troca a situação (audita SET_ACTION_TYPE_ACTIVE); nome/descrição auditam UPDATE_ACTION_TYPE (só nomes). */
export async function updateActionType(id: number, body: unknown, actor: Actor): Promise<ActionTypeDto> {
  assertManagement(actor);
  const { ativo, ...fields } = parseOrThrow(ActionTypeUpdateSchema, body);
  await requireType(id);
  const nomeKey = fields.nome !== undefined ? normalizeActionTypeName(fields.nome) : undefined;
  try {
    const saved = await db().$transaction(async (tx) => {
      const current = await requireType(id, tx);
      const fieldNames = Object.keys(fields).sort();
      const activeChanged = ativo !== undefined && ativo !== current.ativo;
      if (!fieldNames.length && !activeChanged) return current;
      if (nomeKey !== undefined && nomeKey !== current.nomeKey) await assertUnique(tx, nomeKey, id);
      const row = await CaptacaoTipoAcaoModel.update(
        id,
        { ...fields, ...(nomeKey !== undefined ? { nomeKey } : {}), ...(activeChanged ? { ativo } : {}) },
        tx,
      );
      if (fieldNames.length) await audit("UPDATE_ACTION_TYPE", actor.userId, actor.now, [{ details: { actionTypeId: id, fields: fieldNames } }], tx);
      if (activeChanged) await audit("SET_ACTION_TYPE_ACTIVE", actor.userId, actor.now, [{ details: { actionTypeId: id, active: ativo } }], tx);
      return row;
    });
    return toActionTypeDto(saved);
  } catch (err) {
    if (prismaCode(err) === "P2025") throw notFound(TYPE_NOT_FOUND);
    return mapUnique(err, nomeKey);
  }
}

/** Exclui só sem campanhas (409 TYPE_IN_USE com a contagem). Campanha criada entre a contagem e o DELETE cai na FK RESTRICT (P2003). */
export async function deleteActionType(id: number, actor: Actor): Promise<ActionTypeDeleteResponse> {
  assertManagement(actor);
  await requireType(id);
  try {
    await db().$transaction(async (tx) => {
      const campaignCount = await CaptacaoTipoAcaoModel.countCampaigns(id, tx);
      if (campaignCount > 0) throw TYPE_IN_USE(campaignCount);
      await CaptacaoTipoAcaoModel.delete(id, tx);
      await audit("DELETE_ACTION_TYPE", actor.userId, actor.now, [{ details: { actionTypeId: id } }], tx);
    });
    return { success: true };
  } catch (err) {
    if (prismaCode(err) === "P2003") throw TYPE_IN_USE(await CaptacaoTipoAcaoModel.countCampaigns(id));
    if (prismaCode(err) === "P2025") throw notFound(TYPE_NOT_FOUND);
    throw err;
  }
}
