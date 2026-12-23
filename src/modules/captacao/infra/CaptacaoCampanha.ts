import type { Prisma } from "@prisma/client";
import { db } from "../../../platform/db/prisma.ts";
import type { CampaignListQuery } from "../domain/captacaoCampanha.ts";
import type { Client } from "./CaptacaoAgenda.ts";
import { activeWhere } from "./CaptacaoAgendamento.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";

/** Parceiro, tipo de ação, unidade e serviço (referências mínimas), carregados junto da campanha: sem N+1 na listagem. */
const withPartner = {
  partner: { select: { id: true, name: true, active: true } },
  tipoAcao: { select: { id: true, nome: true, descricao: true } },
  unit: { select: { name: true } },
  service: { select: { name: true } },
} satisfies Prisma.CaptacaoCampanhaInclude;

/** Convite público: parceiro (nome e logo; sem coordenador) e nome do tipo de ação. */
const withInvitePublic = {
  partner: { select: { name: true, logoUrl: true } },
  tipoAcao: { select: { nome: true } },
} satisfies Prisma.CaptacaoCampanhaInclude;

export type CampanhaRow = Prisma.CaptacaoCampanhaGetPayload<{ include: typeof withPartner }>;

/** Contagens agregadas por campanha (SEM dado pessoal): agendas e agendamentos por status. */
export type CampaignCounts = { totalAgendas: number; byStatus: Record<string, number> };

/** Campos únicos já ocupados por OUTRA campanha. */
export type CampaignConflicts = { slug: boolean; campaignCode: boolean };

/** Repositório das campanhas de captação. A campanha não grava nada no agendamento: tudo se deriva por `agendaId`. */
export class CaptacaoCampanhaModel {
  static findById(id: number, client: Client = db()) {
    return client.captacaoCampanha.findUnique({ where: { id }, include: withPartner });
  }

  /** Convite: pelo slug público (a página do convite) ou pelo código curto (/c/<código>). Só o que o convite precisa. */
  static findForInviteBySlug(slug: string, client: Client = db()) {
    return client.captacaoCampanha.findUnique({ where: { empresaOperadoraId_slug: { empresaOperadoraId: currentEmpresaId(), slug } }, include: withInvitePublic });
  }

  static findForInviteByShortCode(code: string, client: Client = db()) {
    return client.captacaoCampanha.findUnique({ where: { inviteShortCode: code }, include: withInvitePublic });
  }

  /** Grava o convite (hash do token, código curto e, na troca, o novo instante). Chamar com a campanha travada. */
  static setInvite(
    id: number,
    data: { inviteTokenHash: string; inviteShortCode?: string; inviteRotatedAt?: Date },
    client: Client = db(),
  ) {
    return client.captacaoCampanha.update({ where: { id }, data, include: withPartner });
  }

  /** Slug ou código já usados por outra campanha (mensagem por campo antes do INSERT; o UNIQUE do banco segue como rede). */
  static async conflicts(slug: string | undefined, campaignCode: string | undefined, exceptId: number | null, client: Client = db()): Promise<CampaignConflicts> {
    const or: Prisma.CaptacaoCampanhaWhereInput[] = [];
    if (slug) or.push({ slug });
    if (campaignCode) or.push({ campaignCode });
    if (!or.length) return { slug: false, campaignCode: false };
    const rows = await client.captacaoCampanha.findMany({
      where: { OR: or, ...(exceptId ? { id: { not: exceptId } } : {}) },
      select: { slug: true, campaignCode: true },
    });
    return {
      slug: Boolean(slug) && rows.some((r) => r.slug === slug),
      campaignCode: Boolean(campaignCode) && rows.some((r) => r.campaignCode === campaignCode),
    };
  }

  /** Escapa os curingas do LIKE (`\`, `%`, `_`) para o `q` casar literalmente. */
  static escapeLike(q: string): string {
    return q.replace(/[\\%_]/g, "\\$&");
  }

  /** Listagem paginada (mais recente primeiro: início do período, depois id). `q` casa em nome, slug e código. */
  static async list(query: CampaignListQuery, client: Client = db()) {
    const q = query.q ? CaptacaoCampanhaModel.escapeLike(query.q) : undefined;
    const where: Prisma.CaptacaoCampanhaWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.actionType ? { actionType: query.actionType } : {}),
      ...(query.actionTypeId ? { actionTypeId: query.actionTypeId } : {}),
      ...(query.unitId ? { unitId: query.unitId } : {}),
      ...(query.serviceId ? { serviceId: query.serviceId } : {}),
      ...(q
        ? {
            OR: [
              { name: { contains: q, mode: "insensitive" } },
              { slug: { contains: q, mode: "insensitive" } },
              { campaignCode: { contains: q.toUpperCase() } },
            ],
          }
        : {}),
    };
    const [items, total] = await Promise.all([
      client.captacaoCampanha.findMany({
        where,
        include: withPartner,
        orderBy: [{ startsOn: "desc" }, { id: "desc" }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      client.captacaoCampanha.count({ where }),
    ]);
    return { items, total };
  }

  static create(data: Prisma.CaptacaoCampanhaUncheckedCreateInput, client: Client = db()) {
    return client.captacaoCampanha.create({ data, include: withPartner });
  }

  static update(id: number, data: Prisma.CaptacaoCampanhaUncheckedUpdateInput, client: Client = db()) {
    return client.captacaoCampanha.update({ where: { id }, data, include: withPartner });
  }

  static delete(id: number, client: Client = db()) {
    return client.captacaoCampanha.delete({ where: { id } });
  }

  /**
   * `SELECT ... FOR UPDATE` na campanha (padrão de CaptacaoAgendaModel.lockForUpdate). ORDEM DE LOCK:
   * consentimento global (FOR SHARE) -> campanha -> agenda. Retorna false se a campanha não existe.
   */
  static async lockForUpdate(tx: Client, id: number): Promise<boolean> {
    const rows = await tx.$queryRaw<{ id: number }[]>`SELECT id FROM "captacao_campanhas" WHERE id = ${id} AND "empresa_operadora_id" = ${currentEmpresaId()} FOR UPDATE`;
    return Array.isArray(rows) && rows.length > 0;
  }

  /**
   * `SELECT ... FOR SHARE`: o POST de agendamento segura a campanha (período/status) até o fim da transação, então
   * uma mudança de período (que pede FOR UPDATE) espera os agendamentos em andamento e nenhum cai fora da nova janela.
   */
  static async lockShared(tx: Client, id: number): Promise<boolean> {
    const rows = await tx.$queryRaw<{ id: number }[]>`SELECT id FROM "captacao_campanhas" WHERE id = ${id} AND "empresa_operadora_id" = ${currentEmpresaId()} FOR SHARE`;
    return Array.isArray(rows) && rows.length > 0;
  }

  /** Agendas vinculadas (referência mínima, para o front e para invalidar o cache de disponibilidade). */
  static agendas(campanhaId: number, client: Client = db()) {
    return client.captacaoAgenda.findMany({
      where: { campanhaId },
      select: { id: true, slug: true, name: true, status: true },
      orderBy: { id: "asc" },
    });
  }

  static countAgendas(campanhaId: number, client: Client = db()) {
    return client.captacaoAgenda.count({ where: { campanhaId } });
  }

  /**
   * Agendamentos que OCUPAM vaga (AGENDADO + pendente no prazo) nas agendas da campanha com `slotDate` fora de
   * [startsOn, endsOn] (datas locais da agenda). Mudar o período para deixá-los fora da janela é barrado (409).
   */
  static countHoldingOutside(campanhaId: number, startsOn: Date, endsOn: Date, now: Date, client: Client = db()) {
    return client.captacaoAgendamento.count({
      where: {
        agenda: { campanhaId },
        AND: [activeWhere(now), { OR: [{ slotDate: { lt: startsOn } }, { slotDate: { gt: endsOn } }] }],
      },
    });
  }

  /** Como countHoldingOutside, mas para UMA agenda (a que está sendo vinculada à campanha). */
  static countAgendaHoldingOutside(agendaId: number, startsOn: Date, endsOn: Date, now: Date, client: Client = db()) {
    return client.captacaoAgendamento.count({
      where: {
        agendaId,
        AND: [activeWhere(now), { OR: [{ slotDate: { lt: startsOn } }, { slotDate: { gt: endsOn } }] }],
      },
    });
  }

  /**
   * Contagens AGREGADAS por campanha: nº de agendas e de agendamentos por status, via `agendaId` (a campanha não grava
   * nada no agendamento). Só números: nenhum dado pessoal é lido.
   */
  static async counts(campanhaIds: number[], client: Client = db()): Promise<Map<number, CampaignCounts>> {
    const result = new Map<number, CampaignCounts>(campanhaIds.map((id) => [id, { totalAgendas: 0, byStatus: {} }]));
    if (!campanhaIds.length) return result;
    const agendas = await client.captacaoAgenda.findMany({ where: { campanhaId: { in: campanhaIds } }, select: { id: true, campanhaId: true } });
    const campaignOf = new Map<number, number>();
    for (const a of agendas) {
      if (a.campanhaId == null) continue;
      campaignOf.set(a.id, a.campanhaId);
      result.get(a.campanhaId)!.totalAgendas += 1;
    }
    if (!campaignOf.size) return result;
    const groups = await client.captacaoAgendamento.groupBy({
      by: ["agendaId", "status"],
      where: { agendaId: { in: [...campaignOf.keys()] } },
      _count: { _all: true },
    });
    for (const g of groups) {
      const counts = result.get(campaignOf.get(g.agendaId)!);
      if (counts) counts.byStatus[g.status] = (counts.byStatus[g.status] ?? 0) + g._count._all;
    }
    return result;
  }
}
