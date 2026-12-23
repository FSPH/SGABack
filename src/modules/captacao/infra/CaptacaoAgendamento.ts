import { Prisma } from "@prisma/client";
import { db } from "../../../platform/db/prisma.ts";
import { SLOT_OCCUPYING_STATUSES, canonicalEmail, isActiveBookingStatus, type AdminAppointmentsQuery } from "../domain/captacao.ts";
import { dateKeyToDb, type Client } from "./CaptacaoAgenda.ts";
import { emailStatusSelect } from "./CaptacaoEmailOutbox.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";

/** Nome gravado no lugar do nome do doador ao anonimizar. */
export const ANONYMIZED_NAME = "Anonimizado";

/** Pendente ainda dentro do prazo de confirmação. */
const pendingValid = (now: Date) =>
  ({ status: "PENDENTE_CONFIRMACAO", confirmExpiresAt: { gt: now } }) satisfies Prisma.CaptacaoAgendamentoWhereInput;

/**
 * Agendamentos ATIVOS (ACTIVE_BOOKING_STATUSES): AGENDADO + PENDENTE_CONFIRMACAO não vencido. Fonte única do teto por IP,
 * da checagem pessoa/dia, do cancelamento em lote por IP e do período da campanha.
 */
export const activeWhere = (now: Date) =>
  ({ OR: [{ status: "AGENDADO" }, pendingValid(now)] }) satisfies Prisma.CaptacaoAgendamentoWhereInput;

/** Status que ocupam vaga sem serem ativos (hoje: COMPARECEU). */
const OCCUPYING_BEYOND_ACTIVE: string[] = SLOT_OCCUPYING_STATUSES.filter((st) => !isActiveBookingStatus(st));

/**
 * Linhas que OCUPAM vaga na grade (SLOT_OCCUPYING_STATUSES): as ativas + COMPARECEU (check-in antecipado mantém o
 * horário ocupado). Só para a contagem de vagas (activeInRange/activeInRangeBatch).
 */
export const occupyingWhere = (now: Date) =>
  ({ OR: [...activeWhere(now).OR, { status: { in: OCCUPYING_BEYOND_ACTIVE } }] }) satisfies Prisma.CaptacaoAgendamentoWhereInput;

/** Inclui os textos do e-mail CONFIRMATION (confirmByToken renderiza com eles); toPublic* NUNCA os expõe. */
const agendaRefSelect = {
  slug: true,
  name: true,
  timezone: true,
  instructions: true,
  confirmedSubject: true,
  confirmedBody: true,
} satisfies Prisma.CaptacaoAgendaSelect;
/** Agenda no check-in: além da referência, unidade/serviço onde a senha será emitida. */
const agendaCheckInSelect = { ...agendaRefSelect, unitId: true, serviceId: true } satisfies Prisma.CaptacaoAgendaSelect;
/** Campos da listagem do admin: SEM respostas do questionário (minimização). */
const listSelect = {
  id: true,
  agendaId: true,
  slotStart: true,
  slotDate: true,
  status: true,
  donorName: true,
  donorEmail: true,
  donorPhone: true,
  donorCpf: true,
  createdAt: true,
  confirmExpiresAt: true,
  confirmedAt: true,
  cancelledAt: true,
  anonymizedAt: true,
} satisfies Prisma.CaptacaoAgendamentoSelect;

/** Lista do dia (atendimento): sem e-mail e telefone (a busca por e-mail casa no WHERE, sem devolver o dado). */
const daySelect = {
  id: true,
  agendaId: true,
  slotStart: true,
  slotDate: true,
  status: true,
  donorName: true,
  donorCpf: true,
  createdAt: true,
  confirmExpiresAt: true,
  confirmedAt: true,
  cancelledAt: true,
  anonymizedAt: true,
  triageAlerts: true,
  agenda: { select: { name: true, unitId: true, serviceId: true, timezone: true } },
} satisfies Prisma.CaptacaoAgendamentoSelect;

const detailInclude = {
  questionario: { select: { id: true, version: true } },
  respostas: {
    orderBy: { id: "asc" },
    include: { pergunta: { select: { key: true, text: true, type: true } } },
  },
  emails: { orderBy: { id: "asc" }, select: emailStatusSelect },
} satisfies Prisma.CaptacaoAgendamentoInclude;

export type AppointmentListRow = Prisma.CaptacaoAgendamentoGetPayload<{ select: typeof listSelect }>;
export type AppointmentDetail = Prisma.CaptacaoAgendamentoGetPayload<{ include: typeof detailInclude }>;

/** Termo de busca já classificado pelo service: por nome, ou por CPF/e-mail (personKey HMAC + valor exato). */
export type DaySearch = { name: string } | { cpf: string; personKey: string } | { email: string; personKey: string };

export type DayListFilter = {
  date: string;
  unitId?: number;
  serviceId?: number;
  status?: string;
  search?: DaySearch;
  page: number;
  limit: number;
};

export type DayListRow = Prisma.CaptacaoAgendamentoGetPayload<{ select: typeof daySelect }>;

/** Intervalo de datas locais (inclusive) + filtros de agenda do calendário. */
export type CalendarFilter = { from: string; to: string; unitId?: number; serviceId?: number };

const rangeWhere = (f: { from: string; to: string }) => ({ gte: dateKeyToDb(f.from), lte: dateKeyToDb(f.to) });

/** Filtro por unidade/serviço (pela agenda); vazio quando nenhum filtro foi pedido. */
function agendaScope(f: { unitId?: number; serviceId?: number }): Prisma.CaptacaoAgendamentoWhereInput {
  const agenda: Prisma.CaptacaoAgendaWhereInput = {
    ...(f.unitId !== undefined ? { unitId: f.unitId } : {}),
    ...(f.serviceId !== undefined ? { serviceId: f.serviceId } : {}),
  };
  return Object.keys(agenda).length ? { agenda } : {};
}

/** Prisma não escapa curingas do LIKE: `\`, `%` e `_` do termo do operador viram literais. */
const escapeLike = (v: string) => v.replace(/[\\%_]/g, "\\$&");

function searchConditions(s: DaySearch): Prisma.CaptacaoAgendamentoWhereInput[] {
  if ("name" in s) return [{ donorName: { contains: escapeLike(s.name), mode: "insensitive" } }];
  if ("cpf" in s) return [{ personKey: s.personKey }, { donorCpf: s.cpf }];
  return [{ personKey: s.personKey }, { donorEmail: s.email }];
}

export class CaptacaoAgendamentoModel {
  /**
   * Agendamentos que OCUPAM vaga (ativos + COMPARECEU) entre duas datas locais, inclusive. Traz o `status`: regras que
   * valem só para agendamento ativo (teto por IP, pessoa/dia) filtram com `isActiveBookingStatus`.
   */
  static activeInRange(agendaId: number, fromKey: string, toKey: string, now: Date, client: Client = db()) {
    return client.captacaoAgendamento.findMany({
      where: { agendaId, ...occupyingWhere(now), slotDate: { gte: dateKeyToDb(fromKey), lte: dateKeyToDb(toKey) } },
      select: { slotStart: true, personKey: true, ipHash: true, status: true },
    });
  }

  /** Agendamentos que ocupam vaga para múltiplas agendas no mesmo período (vitrine: evita N queries). */
  static activeInRangeBatch(agendaIds: number[], fromKey: string, toKey: string, now: Date, client: Client = db()) {
    if (agendaIds.length === 0) return Promise.resolve([]);
    return client.captacaoAgendamento.findMany({
      where: { agendaId: { in: agendaIds }, ...occupyingWhere(now), slotDate: { gte: dateKeyToDb(fromKey), lte: dateKeyToDb(toKey) } },
      select: { agendaId: true, slotStart: true, personKey: true, ipHash: true, status: true },
    });
  }

  /** Pendentes de confirmação ainda dentro do prazo da agenda (aviso ao mudar a política de e-mail). */
  static countPending(agendaId: number, now: Date, client: Client = db()) {
    return client.captacaoAgendamento.count({ where: { agendaId, ...pendingValid(now) } });
  }

  /**
   * O agendamento ativo (AGENDADO/pendente no prazo) da pessoa na agenda/dia, com o e-mail para o aviso de
   * tentativa duplicada. Chamado com a agenda travada.
   */
  static findActiveForPerson(tx: Client, agendaId: number, personKey: string, dateKey: string, now: Date) {
    return tx.captacaoAgendamento.findFirst({
      where: { agendaId, personKey, slotDate: dateKeyToDb(dateKey), ...activeWhere(now) },
      select: { id: true, status: true, slotStart: true, donorEmail: true },
      orderBy: { id: "asc" },
    });
  }

  /**
   * Busca por titular em TODAS as agendas (direito de acesso/eliminação). `personKeys` = HMAC calculado
   * com o hasher; `donor` cobre agendamento feito por outra chave (ex.: CPF informado, busca por e-mail).
   */
  static searchByPerson(filter: { personKeys: string[]; donorCpf?: string; donorEmail?: string }, limit: number) {
    const or: Prisma.CaptacaoAgendamentoWhereInput[] = [{ personKey: { in: filter.personKeys } }];
    if (filter.donorCpf) or.push({ donorCpf: filter.donorCpf });
    if (filter.donorEmail) or.push({ donorEmail: filter.donorEmail });
    return db().captacaoAgendamento.findMany({
      where: { anonymizedAt: null, OR: or },
      select: { ...listSelect, agenda: { select: { slug: true, name: true } } },
      orderBy: [{ slotStart: "desc" }, { id: "desc" }],
      take: limit,
    });
  }

  /**
   * Revoga a intenção de guardar o cadastro dos agendamentos PENDENTES do par CPF + e-mail (comparado pelo e-mail
   * canônico): a confirmação posterior não recria o cadastro apagado. Devolve quantos foram zerados.
   */
  static async clearPendingProfileIntent(tx: Client, cpf: string, email: string): Promise<number> {
    const rows = await tx.captacaoAgendamento.findMany({
      where: { status: "PENDENTE_CONFIRMACAO", saveProfile: true, donorCpf: cpf },
      select: { id: true, donorEmail: true },
    });
    const target = canonicalEmail(email);
    const ids = rows.filter((r) => r.donorEmail && canonicalEmail(r.donorEmail) === target).map((r) => r.id);
    if (ids.length === 0) return 0;
    const { count } = await tx.captacaoAgendamento.updateMany({
      where: { id: { in: ids }, status: "PENDENTE_CONFIRMACAO" },
      data: { saveProfile: false, profileConsentSha256: null },
    });
    return count;
  }

  /** Ids ativos (AGENDADO/pendente válido) futuros da mesma agenda com o mesmo ipHash (cancelamento em lote). */
  static async activeFutureByIpHash(agendaId: number, ipHash: string, now: Date, limit: number): Promise<number[]> {
    const rows = await db().captacaoAgendamento.findMany({
      where: { agendaId, ipHash, ...activeWhere(now), slotStart: { gt: now } },
      select: { id: true },
      orderBy: { id: "asc" },
      take: limit,
    });
    return rows.map((r) => r.id);
  }

  /** Quantos ativos (AGENDADO/pendente válido) futuros da agenda vêm do mesmo ipHash, sem contar `excludeId`. */
  static countActiveFutureByIpHash(agendaId: number, ipHash: string, now: Date, excludeId: number) {
    return db().captacaoAgendamento.count({
      where: { agendaId, ipHash, ...activeWhere(now), slotStart: { gt: now }, id: { not: excludeId } },
    });
  }

  static async list(agendaId: number, q: AdminAppointmentsQuery): Promise<{ items: AppointmentListRow[]; total: number }> {
    const where: Prisma.CaptacaoAgendamentoWhereInput = {
      agendaId,
      ...(q.status ? { status: q.status } : {}),
      ...(q.from || q.to
        ? { slotDate: { ...(q.from ? { gte: dateKeyToDb(q.from) } : {}), ...(q.to ? { lte: dateKeyToDb(q.to) } : {}) } }
        : {}),
    };
    const [items, total] = await Promise.all([
      db().captacaoAgendamento.findMany({
        where,
        select: listSelect,
        orderBy: [{ slotStart: "asc" }, { id: "asc" }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      db().captacaoAgendamento.count({ where }),
    ]);
    return { items, total };
  }

  /**
   * Agendamentos de TODAS as agendas num dia local (`slotDate` já é o dia no fuso da agenda), por horário.
   * `search` (texto do operador) NUNCA entra em log; anonimizados ficam fora da busca (o nome vira "Anonimizado").
   */
  static async listByDay(f: DayListFilter): Promise<{ items: DayListRow[]; total: number }> {
    const where: Prisma.CaptacaoAgendamentoWhereInput = {
      slotDate: dateKeyToDb(f.date),
      ...(f.status ? { status: f.status } : {}),
      ...agendaScope(f),
      ...(f.search ? { anonymizedAt: null, OR: searchConditions(f.search) } : {}),
    };
    const [items, total] = await Promise.all([
      db().captacaoAgendamento.findMany({
        where,
        select: daySelect,
        orderBy: [{ slotStart: "asc" }, { id: "asc" }],
        skip: (f.page - 1) * f.limit,
        take: f.limit,
      }),
      db().captacaoAgendamento.count({ where }),
    ]);
    return { items, total };
  }

  /**
   * Calendário (resumo): contagem por dia local e status ARMAZENADO entre duas datas (inclusive), de todas as agendas.
   * `expiredPending` = pendentes com prazo vencido por dia (o status mostrado deles é EXPIRADO; ver captacaoBooking).
   * Só agregados: nenhum dado pessoal sai do banco.
   */
  static async calendarCounts(f: CalendarFilter, now: Date) {
    const where: Prisma.CaptacaoAgendamentoWhereInput = { slotDate: rangeWhere(f), ...agendaScope(f) };
    const [byStatus, expiredPending] = await Promise.all([
      db().captacaoAgendamento.groupBy({ by: ["slotDate", "status"], where, _count: { _all: true } }),
      db().captacaoAgendamento.groupBy({
        by: ["slotDate"],
        where: { ...where, status: "PENDENTE_CONFIRMACAO", confirmExpiresAt: { lte: now } },
        _count: { _all: true },
      }),
    ]);
    return { byStatus, expiredPending };
  }

  /**
   * Calendário (itens): até `take` linhas do intervalo, por horário (mesmo `daySelect` da lista do dia).
   * O service pede `limit + 1` para saber se houve truncamento.
   */
  static listRange(f: CalendarFilter & { status?: string }, take: number): Promise<DayListRow[]> {
    return db().captacaoAgendamento.findMany({
      where: { slotDate: rangeWhere(f), ...(f.status ? { status: f.status } : {}), ...agendaScope(f) },
      select: daySelect,
      orderBy: [{ slotStart: "asc" }, { id: "asc" }],
      take,
    });
  }

  static findDetail(id: number): Promise<AppointmentDetail | null> {
    return db().captacaoAgendamento.findUnique({ where: { id }, include: detailInclude });
  }

  static findById(id: number, client: Client = db()) {
    return client.captacaoAgendamento.findUnique({ where: { id } });
  }

  static findByIdWithAgenda(id: number, client: Client = db()) {
    return client.captacaoAgendamento.findUnique({ where: { id }, include: { agenda: { select: agendaCheckInSelect } } });
  }

  /** Busca pelo hash do token (o token em claro nunca é gravado). */
  static findByTokenHash(tokenHash: string) {
    return db().captacaoAgendamento.findUnique({ where: { tokenHash }, include: { agenda: { select: agendaRefSelect } } });
  }

  static create(tx: Client, data: Omit<Prisma.CaptacaoAgendamentoUncheckedCreateInput, "empresaOperadoraId">) {
    return tx.captacaoAgendamento.create({ data: { ...data, empresaOperadoraId: currentEmpresaId() } });
  }

  /**
   * AGENDADO ou PENDENTE_CONFIRMACAO (não vencido) -> CANCELADO de forma condicional (idempotente sob
   * concorrência). Devolve o status de onde saiu, ou null se nada mudou. Duas tentativas condicionais
   * (primeiro AGENDADO) em vez de ler-e-escrever: uma confirmação concorrente nunca é perdida.
   * `onlyFuture`: o horário ainda não começou (condição no próprio UPDATE, sem janela de corrida).
   */
  static async markCancelled(
    tx: Client,
    id: number,
    now: Date,
    opts: { onlyFuture?: boolean } = {},
  ): Promise<"AGENDADO" | "PENDENTE_CONFIRMACAO" | null> {
    const future = opts.onlyFuture ? { slotStart: { gt: now } } : {};
    const data = { status: "CANCELADO", cancelledAt: now };
    const confirmed = await tx.captacaoAgendamento.updateMany({ where: { id, status: "AGENDADO", ...future }, data });
    if (confirmed.count > 0) return "AGENDADO";
    const pending = await tx.captacaoAgendamento.updateMany({ where: { id, ...pendingValid(now), ...future }, data });
    return pending.count > 0 ? "PENDENTE_CONFIRMACAO" : null;
  }

  // ─── Confirmação por e-mail (double opt-in) ────────────────────────────────

  /** PENDENTE_CONFIRMACAO dentro do prazo -> AGENDADO. Condicional (concorre com a expiração). true se mudou. */
  static async confirmPending(tx: Client, id: number, now: Date): Promise<boolean> {
    const { count } = await tx.captacaoAgendamento.updateMany({
      where: { id, ...pendingValid(now) },
      data: { status: "AGENDADO", confirmedAt: now },
    });
    return count > 0;
  }

  /**
   * Pendentes vencidos -> EXPIRADO (libera a vaga). Condicional: nunca pega um que acabou de ser
   * confirmado (o UPDATE de linha serializa com confirmPending). `agendaId` restringe à agenda (chamada
   * com ela travada, antes de contar vagas e de checar pessoa/dia).
   */
  static async expirePending(client: Client, now: Date, agendaId?: number): Promise<number> {
    const { count } = await client.captacaoAgendamento.updateMany({
      where: {
        ...(agendaId !== undefined ? { agendaId } : {}),
        status: "PENDENTE_CONFIRMACAO",
        confirmExpiresAt: { lte: now },
      },
      data: { status: "EXPIRADO" },
    });
    return count;
  }

  /** EXPIRADO ainda com dados pessoais (estado terminal: anonimizar sem corrida). */
  static async expiredNotAnonymized(limit: number): Promise<number[]> {
    const rows = await db().captacaoAgendamento.findMany({
      where: { status: "EXPIRADO", anonymizedAt: null },
      select: { id: true },
      orderBy: { id: "asc" },
      take: limit,
    });
    return rows.map((r) => r.id);
  }

  /** Troca de status condicionada ao status atual (evita sobrescrever cancelamento concorrente). */
  static async updateStatusFrom(id: number, from: readonly string[], status: string, client: Client = db()): Promise<boolean> {
    const { count } = await client.captacaoAgendamento.updateMany({
      where: { id, status: { in: [...from] } },
      data: { status },
    });
    return count > 0;
  }

  /** Leitura (dentro da transação, depois do UPDATE que trava a linha) do vínculo com a senha e do nome do doador. */
  static findTicketLink(id: number, client: Client = db()) {
    return client.captacaoAgendamento.findUnique({ where: { id }, select: { ticketId: true, donorName: true } });
  }

  static async setTicketId(id: number, ticketId: number, client: Client = db()) {
    await client.captacaoAgendamento.update({ where: { id }, data: { ticketId } });
  }

  // ─── Retenção / LGPD ──────────────────────────────────────────────────────

  /** Ids ainda não anonimizados cujo horário já passou do corte da retenção. */
  static async retentionCandidates(cutoff: Date, limit: number): Promise<number[]> {
    const rows = await db().captacaoAgendamento.findMany({
      where: { anonymizedAt: null, slotStart: { lt: cutoff } },
      select: { id: true },
      orderBy: { id: "asc" },
      take: limit,
    });
    return rows.map((r) => r.id);
  }

  static async deleteRespostas(tx: Client, ids: number[]) {
    if (ids.length === 0) return 0;
    const { count } = await tx.captacaoResposta.deleteMany({ where: { agendamentoId: { in: ids } } });
    return count;
  }

  /** Respostas (dado de saúde) de agendamentos cujo horário é anterior ao corte, anonimizados ou não. */
  static async deleteRespostasForSlotsBefore(cutoff: Date) {
    const { count } = await db().captacaoResposta.deleteMany({ where: { agendamento: { slotStart: { lt: cutoff } } } });
    return count;
  }

  /** Senhas (ticket_id) vinculadas aos agendamentos `ids` (check-in). */
  static async ticketIdsOf(tx: Client, ids: number[]): Promise<number[]> {
    if (ids.length === 0) return [];
    const rows = await tx.captacaoAgendamento.findMany({ where: { id: { in: ids }, ticketId: { not: null } }, select: { ticketId: true } });
    return rows.map((r) => r.ticketId!);
  }

  /** Todas as senhas vinculadas a algum agendamento (check-in), para a limpeza do nome por idade. */
  static async linkedTicketIds(): Promise<number[]> {
    const rows = await db().captacaoAgendamento.findMany({ where: { ticketId: { not: null } }, select: { ticketId: true } });
    return rows.map((r) => r.ticketId!);
  }

  /**
   * Anonimiza (idempotente: só linhas com anonymized_at nulo). Apaga contato/CPF/nascimento/IP, troca
   * personKey e tokenHash (re-identificáveis: HMAC com o pepper / link do e-mail) por valores sem vínculo
   * e reduz os instantes ao dia (horário exato + agenda ajudaria a reidentificar): slot_start vira a
   * meia-noite UTC do dia local (slot_date), consent_at/created_at/cancelled_at truncados ao dia (UTC).
   * Devolve os ids efetivamente anonimizados agora.
   */
  static async anonymize(tx: Client, ids: number[], now: Date): Promise<number[]> {
    if (ids.length === 0) return [];
    const rows = await tx.$queryRaw<{ id: number }[]>`
      UPDATE "captacao_agendamentos"
      SET "donor_name" = ${ANONYMIZED_NAME}, "donor_email" = NULL, "donor_phone" = NULL, "donor_cpf" = NULL,
          "donor_birth_date" = NULL, "ip_hash" = NULL, "person_key" = 'anon:' || "id",
          "confirm_expires_at" = NULL,
          "token_hash" = 'anon:' || "id",
          "slot_start" = ("slot_date"::timestamp AT TIME ZONE 'UTC'),
          "consent_at" = (date_trunc('day', "consent_at" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),
          "created_at" = (date_trunc('day', "created_at" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),
          "cancelled_at" = (date_trunc('day', "cancelled_at" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),
          "anonymized_at" = ${now}, "updated_at" = ${now}
      WHERE "id" IN (${Prisma.join(ids)}) AND "empresa_operadora_id" = ${currentEmpresaId()} AND "anonymized_at" IS NULL
      RETURNING "id"`;
    return rows.map((r) => r.id);
  }
}
