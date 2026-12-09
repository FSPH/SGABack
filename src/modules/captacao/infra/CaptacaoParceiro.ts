import type { Prisma } from "@prisma/client";
import { db } from "../../../platform/db/prisma.ts";
import { normalizePartnerName, type PartnerListQuery } from "../domain/captacaoParceiro.ts";
import type { Client } from "./CaptacaoAgenda.ts";
import { DEFAULT_EMPRESA_ID } from "../../../platform/tenant/defaultEmpresa.ts";

/** Sempre com a contagem de campanhas (uma só consulta, sem N+1). */
const withCount = { _count: { select: { campanhas: true } } } satisfies Prisma.CaptacaoParceiroInclude;

export type PartnerRow = Prisma.CaptacaoParceiroGetPayload<{ include: typeof withCount }>;

/** Repositório dos parceiros da captação. Unicidade por `nameKey` (normalizePartnerName) e por CNPJ (só dígitos). */
export class CaptacaoParceiroModel {
  static findById(id: number, client: Client = db()) {
    return client.captacaoParceiro.findUnique({ where: { id }, include: withCount });
  }

  static findByNameKey(nameKey: string, client: Client = db()) {
    return client.captacaoParceiro.findUnique({ where: { empresaOperadoraId_nameKey: { empresaOperadoraId: DEFAULT_EMPRESA_ID, nameKey } }, include: withCount });
  }

  static findByCnpj(cnpj: string, client: Client = db()) {
    return client.captacaoParceiro.findUnique({ where: { empresaOperadoraId_cnpj: { empresaOperadoraId: DEFAULT_EMPRESA_ID, cnpj } }, include: withCount });
  }

  /** Escapa os curingas do LIKE (`\`, `%`, `_`) para o `q` casar literalmente. */
  static escapeLike(q: string): string {
    return q.replace(/[\\%_]/g, "\\$&");
  }

  /** Listagem paginada por nome. `q` casa no nome sem acento/caixa (nameKey) e, de quebra, no nome literal. */
  static async list(query: PartnerListQuery, client: Client = db()) {
    const key = query.q ? normalizePartnerName(query.q) : "";
    const where: Prisma.CaptacaoParceiroWhereInput = {
      ...(query.active !== undefined ? { active: query.active } : {}),
      ...(query.q
        ? {
            OR: [
              ...(key ? [{ nameKey: { contains: CaptacaoParceiroModel.escapeLike(key) } }] : []),
              { name: { contains: CaptacaoParceiroModel.escapeLike(query.q), mode: "insensitive" as const } },
            ],
          }
        : {}),
    };
    const [items, total] = await Promise.all([
      client.captacaoParceiro.findMany({
        where,
        include: withCount,
        orderBy: [{ nameKey: "asc" }, { id: "asc" }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      client.captacaoParceiro.count({ where }),
    ]);
    return { items, total };
  }

  static create(data: Prisma.CaptacaoParceiroUncheckedCreateInput, client: Client = db()) {
    return client.captacaoParceiro.create({ data, include: withCount });
  }

  static update(id: number, data: Prisma.CaptacaoParceiroUncheckedUpdateInput, client: Client = db()) {
    return client.captacaoParceiro.update({ where: { id }, data, include: withCount });
  }

  static delete(id: number, client: Client = db()) {
    return client.captacaoParceiro.delete({ where: { id } });
  }

  static countCampaigns(partnerId: number, client: Client = db()) {
    return client.captacaoCampanha.count({ where: { partnerId } });
  }
}
