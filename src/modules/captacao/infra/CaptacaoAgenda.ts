import type { Prisma } from "@prisma/client";
import { db } from "../../../platform/db/prisma.ts";
import type { AgendaRegraInput, BloqueioInput } from "../domain/captacao.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";

export type Client = Prisma.TransactionClient;

/** "YYYY-MM-DD" -> Date para colunas @db.Date (meia-noite UTC, como o Prisma devolve). */
export const dateKeyToDb = (key: string) => new Date(`${key}T00:00:00Z`);

/** Campanha de origem: só o que limita a oferta (status/período) e o que o público pode ver (name, publicText). */
export const campanhaGateSelect = {
  id: true,
  /** Só para o gate do convite (audienceKind FECHADO_PARCEIRO + o que entra na derivação do token): nunca sai no JSON público (toPublicCampaign é whitelist). */
  audienceKind: true,
  inviteTokenHash: true,
  inviteRotatedAt: true,
  name: true,
  publicText: true,
  status: true,
  startsOn: true,
  endsOn: true,
  bookingOpensAt: true,
  bookingClosesAt: true,
  /** Categoria pública da vitrine (nome e descrição do tipo de ação; nada mais do tipo). */
  tipoAcao: { select: { nome: true, descricao: true } },
} satisfies Prisma.CaptacaoCampanhaSelect;

const scheduleInclude = {
  campanha: { select: campanhaGateSelect },
  regras: { orderBy: [{ kind: "asc" }, { weekday: "asc" }, { date: "asc" }, { startTime: "asc" }] },
  bloqueios: { orderBy: [{ date: "asc" }, { startTime: "asc" }] },
} satisfies Prisma.CaptacaoAgendaInclude;

const listActiveSelect = {
  id: true,
  slug: true,
  name: true,
  description: true,
  unitId: true,
  serviceId: true,
  status: true,
  timezone: true,
  publishedQuestionnaireId: true,
  minAge: true,
  maxAge: true,
  acceptsMinors: true,
  campanha: { select: campanhaGateSelect },
} satisfies Prisma.CaptacaoAgendaSelect;

export type AgendaWithSchedule = Prisma.CaptacaoAgendaGetPayload<{ include: typeof scheduleInclude }>;

/** Repositório das agendas de captação (e de suas regras/bloqueios, que pertencem ao agregado). */
export class CaptacaoAgendaModel {
  static findAll(filter: { unitId?: number; serviceId?: number; status?: string; semCampanha?: boolean } = {}) {
    return db().captacaoAgenda.findMany({
      where: {
        ...(filter.unitId ? { unitId: filter.unitId } : {}),
        ...(filter.serviceId ? { serviceId: filter.serviceId } : {}),
        ...(filter.semCampanha ? { campanhaId: null } : {}),
        ...(filter.status ? { status: filter.status } : {}),
      },
      orderBy: { name: "asc" },
    });
  }

  static findById(id: number, client: Client = db()): Promise<AgendaWithSchedule | null> {
    return client.captacaoAgenda.findUnique({ where: { id }, include: scheduleInclude });
  }

  static findBySlug(slug: string, client: Client = db()): Promise<AgendaWithSchedule | null> {
    return client.captacaoAgenda.findUnique({ where: { empresaOperadoraId_slug: { empresaOperadoraId: currentEmpresaId(), slug } }, include: scheduleInclude });
  }

  /**
   * Candidatas à vitrine pública (ou, com `campanhaId`, às agendas do convite da campanha): ACTIVE, com os campos de vitrine e os que a regra de oferta
   * (captacaoBooking.offerProblems, que também depende do consentimento global) precisa para o filtro final.
   */
  static listActive(filter: { unitId?: number; serviceId?: number; campanhaId?: number } = {}) {
    return db().captacaoAgenda.findMany({
      where: {
        status: "ACTIVE",
        ...(filter.unitId ? { unitId: filter.unitId } : {}),
        ...(filter.serviceId ? { serviceId: filter.serviceId } : {}),
        ...(filter.campanhaId ? { campanhaId: filter.campanhaId } : {}),
      },
      select: listActiveSelect,
      orderBy: { name: "asc" },
    });
  }

  static create(data: Prisma.CaptacaoAgendaUncheckedCreateInput, client: Client = db()) {
    return client.captacaoAgenda.create({ data });
  }

  static update(id: number, data: Prisma.CaptacaoAgendaUncheckedUpdateInput, client: Client = db()) {
    return client.captacaoAgenda.update({ where: { id }, data });
  }

  static async delete(id: number) {
    await db().captacaoAgenda.deleteMany({ where: { id } });
  }

  static countAppointments(agendaId: number) {
    return db().captacaoAgendamento.count({ where: { agendaId } });
  }

  /** Convocações por WhatsApp + configuração da convocação automática que apontam para a agenda (FKs RESTRICT, migration 20261226000001). */
  static async countConvocacaoRefs(agendaId: number): Promise<number> {
    const [convocacoes, config] = await Promise.all([
      db().hemovidaConvocacao.count({ where: { agendaId } }),
      db().captacaoConvocacaoAutoConfig.count({ where: { agendaId } }),
    ]);
    return convocacoes + config;
  }

  /**
   * `SELECT ... FOR UPDATE` na linha da agenda (padrão de RoomModel.claim): serializa criação de
   * agendamento, troca de questionário e publicação. Retorna false se a agenda não existe.
   */
  static async lockForUpdate(tx: Client, id: number): Promise<boolean> {
    const rows = await tx.$queryRaw<{ id: number }[]>`SELECT id FROM "captacao_agendas" WHERE id = ${id} AND "empresa_operadora_id" = ${currentEmpresaId()} FOR UPDATE`;
    return Array.isArray(rows) && rows.length > 0;
  }

  /** Substitui o conjunto de regras de atendimento. */
  static async replaceRegras(tx: Client, agendaId: number, regras: AgendaRegraInput[]) {
    await tx.captacaoAgendaRegra.deleteMany({ where: { agendaId } });
    if (!regras.length) return;
    await tx.captacaoAgendaRegra.createMany({
      data: regras.map((r) => ({
        agendaId,
        kind: r.kind,
        weekday: r.kind === "WEEKLY" ? r.weekday : null,
        date: r.kind === "DATE" ? dateKeyToDb(r.date) : null,
        startTime: r.startTime,
        endTime: r.endTime,
        slotIntervalMinutes: r.slotIntervalMinutes,
        slotCapacity: r.slotCapacity ?? null,
        dailyCapacity: r.dailyCapacity ?? null,
      })),
    });
  }

  /** Substitui o conjunto de bloqueios. */
  static async replaceBloqueios(tx: Client, agendaId: number, bloqueios: BloqueioInput[]) {
    await tx.captacaoBloqueio.deleteMany({ where: { agendaId } });
    if (!bloqueios.length) return;
    await tx.captacaoBloqueio.createMany({
      data: bloqueios.map((b) => ({
        agendaId,
        date: dateKeyToDb(b.date),
        startTime: b.startTime ?? null,
        endTime: b.endTime ?? null,
        reason: b.reason ?? null,
      })),
    });
  }
}
