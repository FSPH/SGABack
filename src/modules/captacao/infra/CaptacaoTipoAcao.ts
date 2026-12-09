import type { Prisma } from "@prisma/client";
import { db } from "../../../platform/db/prisma.ts";
import type { Client } from "./CaptacaoAgenda.ts";
import { DEFAULT_EMPRESA_ID } from "../../../platform/tenant/defaultEmpresa.ts";

/** Sempre com a contagem de campanhas (uma só consulta, sem N+1). */
const withCount = { _count: { select: { campanhas: true } } } satisfies Prisma.CaptacaoTipoAcaoInclude;

export type ActionTypeRow = Prisma.CaptacaoTipoAcaoGetPayload<{ include: typeof withCount }>;

/** Repositório dos tipos de ação da captação. Unicidade por `nomeKey` (normalizeActionTypeName). */
export class CaptacaoTipoAcaoModel {
  static findById(id: number, client: Client = db()) {
    return client.captacaoTipoAcao.findUnique({ where: { id }, include: withCount });
  }

  static findByNameKey(nomeKey: string, client: Client = db()) {
    return client.captacaoTipoAcao.findUnique({ where: { empresaOperadoraId_nomeKey: { empresaOperadoraId: DEFAULT_EMPRESA_ID, nomeKey } }, include: withCount });
  }

  /** Todos (inclusive inativos), por nome. São poucos: sem paginação. */
  static async list(client: Client = db()) {
    const items = await client.captacaoTipoAcao.findMany({ include: withCount, orderBy: [{ nomeKey: "asc" }, { id: "asc" }] });
    return { items, total: items.length };
  }

  static create(data: Prisma.CaptacaoTipoAcaoUncheckedCreateInput, client: Client = db()) {
    return client.captacaoTipoAcao.create({ data, include: withCount });
  }

  static update(id: number, data: Prisma.CaptacaoTipoAcaoUncheckedUpdateInput, client: Client = db()) {
    return client.captacaoTipoAcao.update({ where: { id }, data, include: withCount });
  }

  static delete(id: number, client: Client = db()) {
    return client.captacaoTipoAcao.delete({ where: { id } });
  }

  static countCampaigns(actionTypeId: number, client: Client = db()) {
    return client.captacaoCampanha.count({ where: { actionTypeId } });
  }
}
