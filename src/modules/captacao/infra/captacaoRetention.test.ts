import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Prisma } from "@prisma/client";
import { createPrismaMock } from "../../../test/prismaMock.ts";

let prismaMock: any = createPrismaMock();
vi.mock("../../../platform/db/prisma.ts", () => ({
  db: () => prismaMock,
  // forEachEmpresa (jobs periódicos): uma empresa ativa (id 1)
  dbUnscoped: () => ({ empresaOperadora: { findMany: async () => [{ id: 1 }] } }),
}));

const {
  DEFAULT_RETENTION_DAYS,
  EMAIL_QUOTA_RETENTION_HOURS,
  PENDING_SWEEP_INTERVAL_MS,
  RETENTION_INTERVAL_MS,
  CAMPAIGN_INVITE_TTL_HOURS,
  anonymizeAppointmentNow,
  retentionDaysFromEnv,
  runPendingExpiry,
  runRetention,
  startRetentionJob,
} = await import("./captacaoRetention.ts");

const NOW = new Date("2026-11-02T12:00:00.000Z");
const DAY = 24 * 60 * 60_000;

type Row = {
  id: number;
  slotStart: Date;
  anonymizedAt: Date | null;
  donorName: string | null;
  donorEmail: string | null;
  donorPhone: string | null;
  donorCpf: string | null;
  donorBirthDate: Date | null;
  ipHash: string | null;
  personKey: string;
  status: string;
  confirmExpiresAt?: Date | null;
  ticketId?: number | null;
};
type Outbox = { id: number; agendamentoId: number | null; kind: string; status: string; toEmail: string | null; subject: string | null; textBody: string | null; htmlBody: string | null; createdAt: Date; sentAt: Date | null; lastError?: string | null };

/**
 * Banco em memória com a semântica das queries da retenção (filtros do Prisma usados pelos models e o
 * UPDATE ... RETURNING da anonimização), para provar "só o que passou do prazo" e idempotência.
 */
function fakeDb(rows: Row[], respostas: { agendamentoId: number }[], outbox: Outbox[]) {
  const inIds = (w: any, v: number | null) => !w || (v !== null && w.in.includes(v));
  const byId = (id: number | null) => rows.find((r) => r.id === id);
  // Escalar do Prisma: valor exato, { in }, { not } (inclusive { not: null }).
  const matchScalar = (value: unknown, w: any) =>
    w === undefined ||
    (w === null || typeof w !== "object" ? value === w : w.in ? w.in.includes(value) : "not" in w ? value !== w.not : true);
  // Relação do Prisma: agendamento: { OR: [{ slotStart: { lt } }, { status: { not } }, { confirmExpiresAt: { lte } }] }
  const matchAgendamento = (id: number | null, w: any) => {
    const r = byId(id);
    if (!r) return false;
    return w.OR.some((c: any) =>
      c.slotStart
        ? r.slotStart < c.slotStart.lt
        : c.confirmExpiresAt
          ? r.confirmExpiresAt != null && r.confirmExpiresAt <= c.confirmExpiresAt.lte
          : matchScalar(r.status, c.status),
    );
  };
  // where do outbox com AND/OR aninhados (mesma semântica do Prisma para os campos usados pelo model).
  const matchOutbox = (o: Outbox, where: any): boolean =>
    Object.entries(where).every(([k, w]: [string, any]) => {
      if (k === "AND") return w.every((c: any) => matchOutbox(o, c));
      if (k === "OR") return w.some((c: any) => matchOutbox(o, c));
      if (k === "agendamento") return matchAgendamento(o.agendamentoId, w);
      if (k === "agendamentoId") return inIds(w, o.agendamentoId);
      if (k === "createdAt") return o.createdAt < w.lt;
      if (k === "sentAt") return o.sentAt !== null && o.sentAt < w.lt;
      return matchScalar((o as any)[k], w);
    });

  const mock: any = createPrismaMock();
  mock.captacaoAgendamento.findMany.mockImplementation(async ({ where, take, select }: any) =>
    // Vínculo com a senha do check-in (ticketIdsOf / linkedTicketIds)
    select?.ticketId
      ? rows.filter((r) => r.ticketId != null && (!where.id || where.id.in.includes(r.id))).map((r) => ({ ticketId: r.ticketId }))
      : rows
      .filter((r) => r.anonymizedAt === null && (where.status ? r.status === where.status : r.slotStart < where.slotStart.lt))
      .slice(0, take)
      .map((r) => ({ id: r.id })),
  );
  // Expiração de pendentes vencidos (único updateMany de agendamento na retenção).
  mock.captacaoAgendamento.updateMany.mockImplementation(async ({ where, data }: any) => {
    const hit = rows.filter(
      (r) => r.status === where.status && r.confirmExpiresAt != null && r.confirmExpiresAt <= where.confirmExpiresAt.lte,
    );
    for (const r of hit) Object.assign(r, data);
    return { count: hit.length };
  });
  mock.$queryRaw.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const q = Prisma.sql(strings, ...values);
    expect(q.sql).toMatch(/"anonymized_at" IS NULL/);
    expect(q.sql).toMatch(/"person_key" = 'anon:' \|\| "id"/);
    // token_hash sem vínculo com o link do e-mail; instantes reduzidos ao dia
    expect(q.sql).toMatch(/"token_hash" = 'anon:' \|\| "id"/);
    expect(q.sql).toMatch(/"slot_start" = \("slot_date"::timestamp AT TIME ZONE 'UTC'\)/);
    for (const col of ["consent_at", "created_at", "cancelled_at"]) {
      expect(q.sql).toContain(`"${col}" = (date_trunc('day', "${col}" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`);
    }
    const [name, now, , ...ids] = q.values as [string, Date, Date, ...number[]];
    const changed = rows.filter((r) => ids.includes(r.id) && r.anonymizedAt === null);
    for (const r of changed) {
      Object.assign(r, { donorName: name, donorEmail: null, donorPhone: null, donorCpf: null, donorBirthDate: null, ipHash: null, personKey: `anon:${r.id}`, anonymizedAt: now });
    }
    return changed.map((r) => ({ id: r.id }));
  });
  mock.captacaoResposta.deleteMany.mockImplementation(async ({ where }: any) => {
    const before = respostas.length;
    const hit = (a: { agendamentoId: number }) =>
      where.agendamentoId ? where.agendamentoId.in.includes(a.agendamentoId) : (byId(a.agendamentoId)?.slotStart ?? NOW) < where.agendamento.slotStart.lt;
    for (let i = respostas.length - 1; i >= 0; i--) if (hit(respostas[i])) respostas.splice(i, 1);
    return { count: before - respostas.length };
  });
  mock.captacaoAuditLog.deleteMany.mockResolvedValue({ count: 0 });
  mock.$executeRaw.mockResolvedValue(0); // tickets.customer_name (verificado por SQL nos testes próprios)
  mock.captacaoEmailOutbox.updateMany.mockImplementation(async ({ where, data }: any) => {
    const hit = outbox.filter((o) => matchOutbox(o, where));
    for (const o of hit) Object.assign(o, data);
    return { count: hit.length };
  });
  mock.captacaoEmailOutbox.deleteMany.mockImplementation(async ({ where }: any) => {
    const hit = outbox.filter((o) => matchOutbox(o, where));
    for (const o of hit) outbox.splice(outbox.indexOf(o), 1);
    return { count: hit.length };
  });
  return mock;
}

const person = (id: number, slotStart: Date): Row => ({
  id,
  slotStart,
  anonymizedAt: null,
  donorName: "Maria Silva",
  donorEmail: "maria@example.com",
  donorPhone: "11999999999",
  donorCpf: "12345678909",
  donorBirthDate: new Date("1990-01-01T00:00:00Z"),
  ipHash: "h".repeat(64),
  personKey: "k".repeat(64),
  status: "AGENDADO",
});

const mail = (id: number, agendamentoId: number | null, status: string, extra: Partial<Outbox> = {}): Outbox => ({
  id,
  agendamentoId,
  kind: "CONFIRMATION",
  status,
  toEmail: "maria@example.com",
  subject: "s",
  textBody: "t",
  htmlBody: "h",
  createdAt: NOW,
  sentAt: null,
  ...extra,
});

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete process.env.CAPTACAO_RETENTION_DAYS;
  delete process.env.CAPTACAO_ANSWERS_RETENTION_DAYS;
  delete process.env.CAPTACAO_AUDIT_RETENTION_DAYS;
});

describe("retentionDaysFromEnv", () => {
  it("padrão 90; valor válido; inválido volta ao padrão com aviso", () => {
    expect(retentionDaysFromEnv({})).toBe(DEFAULT_RETENTION_DAYS);
    expect(DEFAULT_RETENTION_DAYS).toBe(90);
    expect(retentionDaysFromEnv({ CAPTACAO_RETENTION_DAYS: "30" })).toBe(30);
    for (const bad of ["0", "-5", "abc", "1.5", "99999"]) expect(retentionDaysFromEnv({ CAPTACAO_RETENTION_DAYS: bad })).toBe(90);
    expect(console.warn).toHaveBeenCalled();
  });
});

describe("runRetention", () => {
  it("anonimiza só o que passou do prazo, apaga respostas e limpa o outbox; idempotente", async () => {
    const old = person(1, new Date(NOW.getTime() - 91 * DAY));
    const recent = person(2, new Date(NOW.getTime() - 89 * DAY));
    const future = person(3, new Date(NOW.getTime() + DAY));
    const rows = [old, recent, future];
    const respostas = [{ agendamentoId: 1 }, { agendamentoId: 1 }, { agendamentoId: 2 }];
    const outbox = [
      mail(10, 1, "SENT", { subject: null, textBody: null, htmlBody: null, sentAt: new Date(NOW.getTime() - 91 * DAY) }),
      mail(11, 1, "PENDING"),
      mail(12, 2, "FAILED"),
      mail(13, 2, "SENT", { subject: null, textBody: null, htmlBody: null, sentAt: new Date(NOW.getTime() - 10 * DAY) }),
    ];
    prismaMock = fakeDb(rows, respostas, outbox);

    const first = await runRetention(NOW, 90);
    expect(first.anonymized).toBe(1);
    // 2 do anonimizado + 1 do "recente" (89 dias > 7 dias da retenção de respostas)
    expect(first.respostasDeleted).toBe(3);
    expect(old).toMatchObject({
      donorName: "Anonimizado",
      donorEmail: null,
      donorPhone: null,
      donorCpf: null,
      donorBirthDate: null,
      ipHash: null,
      personKey: "anon:1",
      anonymizedAt: NOW,
    });
    // Dentro do prazo: intocado
    expect(recent).toMatchObject({ donorName: "Maria Silva", donorEmail: "maria@example.com", anonymizedAt: null });
    expect(future.anonymizedAt).toBeNull();
    expect(respostas).toEqual([]);
    // Outbox do anonimizado: sem destinatário/corpo; o que não saiu não sai mais
    const pending = outbox.find((o) => o.id === 11)!;
    expect(pending).toMatchObject({ status: "FAILED", lastError: "RETENTION", toEmail: null, subject: null, textBody: null, htmlBody: null });
    // SENT há > 30 dias: apagado; SENT recente fica (do agendamento ainda no prazo, com destinatário)
    expect(outbox.map((o) => o.id)).toEqual([11, 12, 13]);
    expect(first.outboxDeleted).toBe(1);
    // Confirmação FAILED de horário que já passou: perde o corpo (token), mantém o destinatário até a retenção
    expect(outbox.find((o) => o.id === 12)).toMatchObject({ toEmail: "maria@example.com", htmlBody: null, textBody: null });

    const snapshot = JSON.stringify({ rows, respostas, outbox });
    const second = await runRetention(NOW, 90);
    expect(second).toEqual({ ticketNamesCleared: 0, anonymized: 0, respostasDeleted: 0, outboxCleared: 0, outboxDeleted: 0, auditDeleted: 0 });
    expect(JSON.stringify({ rows, respostas, outbox })).toBe(snapshot);
  });

  it("outbox criado antes do corte perde o conteúdo mesmo sem vínculo (agendamentoId nulo); SENDING em curso é preservado", async () => {
    const outbox = [
      mail(20, null, "FAILED", { createdAt: new Date(NOW.getTime() - 100 * DAY) }),
      mail(21, null, "SENDING", { createdAt: new Date(NOW.getTime() - 100 * DAY) }),
      mail(22, null, "FAILED", { createdAt: new Date(NOW.getTime() - DAY) }),
    ];
    prismaMock = fakeDb([], [], outbox);
    const r = await runRetention(NOW, 90);
    expect(r.outboxCleared).toBe(1);
    expect(outbox[0]).toMatchObject({ toEmail: null, htmlBody: null });
    expect(outbox[1].htmlBody).toBe("h");
    expect(outbox[2].htmlBody).toBe("h");
  });

  it("processa em lotes até esvaziar", async () => {
    const rows = Array.from({ length: 450 }, (_, i) => person(i + 1, new Date(NOW.getTime() - 200 * DAY)));
    prismaMock = fakeDb(rows, [], []);
    const r = await runRetention(NOW, 90);
    expect(r.anonymized).toBe(450);
    expect(rows.every((x) => x.anonymizedAt !== null)).toBe(true);
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(3);
  });

  it("usa CAPTACAO_RETENTION_DAYS do env por padrão", async () => {
    process.env.CAPTACAO_RETENTION_DAYS = "10";
    const row = person(1, new Date(NOW.getTime() - 11 * DAY));
    prismaMock = fakeDb([row], [], []);
    expect((await runRetention(NOW)).anonymized).toBe(1);
  });
});

describe("nome do doador na senha do check-in (tickets.customer_name)", () => {
  const sqlOf = (call: any[]) => Prisma.sql(call[0], ...call.slice(1));

  const withTicket = (row: Row, ticketId: number): Row => ({ ...row, ticketId });
  const clearsOf = () => prismaMock.$executeRaw.mock.calls.map(sqlOf).filter((q: any) => q.sql.includes('UPDATE "tickets"'));

  it("a anonimização zera o nome da senha vinculada na mesma transação, sem apagar o vínculo", async () => {
    prismaMock = fakeDb([withTicket(person(1, new Date(NOW.getTime() - 91 * DAY)), 501)], [], []);
    await runRetention(NOW, 90);
    const [clear] = clearsOf();
    expect(clear.sql).toMatch(/SET "customer_name" = NULL/);
    expect(clear.sql).not.toMatch(/SET "ticket_id"/);
    expect(clear.values).toEqual([1, 501]);
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
  });

  it("anonimização manual (gestão/titular) usa o mesmo caminho", async () => {
    prismaMock = fakeDb([withTicket(person(7, new Date(NOW.getTime() + DAY)), 707)], [], []);
    await anonymizeAppointmentNow(7, NOW);
    expect(clearsOf().some((q: any) => q.sql.includes('"customer_name" = NULL') && q.values.includes(707))).toBe(true);
  });

  it("agendamento sem senha vinculada não toca tickets", async () => {
    prismaMock = fakeDb([person(7, new Date(NOW.getTime() + DAY))], [], []);
    await anonymizeAppointmentNow(7, NOW);
    expect(clearsOf()).toEqual([]);
  });

  it("limpeza por idade: só tickets de agendados, corte padrão de 1 dia e configurável por env", async () => {
    // Agendamento já anonimizado (fora do lote), mas com senha vinculada: entra na limpeza por idade.
    prismaMock = fakeDb([{ ...withTicket(person(1, new Date(NOW.getTime() + DAY)), 41), anonymizedAt: NOW }], [], []);
    prismaMock.$executeRaw.mockResolvedValue(3);
    const r = await runRetention(NOW);
    expect(r.ticketNamesCleared).toBe(3);
    const [q] = clearsOf();
    expect(q.sql).toMatch(/"customer_name" IS NOT NULL\s+AND "createdAt" < \?/);
    expect(q.values).toEqual([new Date(NOW.getTime() - DAY), 1, 41]);

    process.env.CAPTACAO_TICKET_NAME_RETENTION_DAYS = "5";
    prismaMock.$executeRaw.mockClear();
    await runRetention(NOW);
    expect(clearsOf()[0].values).toEqual([new Date(NOW.getTime() - 5 * DAY), 1, 41]);
    delete process.env.CAPTACAO_TICKET_NAME_RETENTION_DAYS;
  });

  it("anonimização: leitura do vínculo e UPDATE de tickets rodam na tx da anonimização (nunca no client global)", async () => {
    const rows = [withTicket(person(1, new Date(NOW.getTime() - 91 * DAY)), 501), person(2, new Date(NOW.getTime() - 91 * DAY))];
    prismaMock = fakeDb(rows, [], []);
    const tx = fakeDb(rows, [], []); // mesmo "banco" (arrays compartilhados), outro client
    prismaMock.$transaction.mockImplementation(async (cb: (t: any) => unknown) => cb(tx));
    await runRetention(NOW, 90, { ticketNameDays: 1 });
    const txClears = tx.$executeRaw.mock.calls.map(sqlOf).filter((q: any) => q.sql.includes('UPDATE "tickets"'));
    expect(txClears).toHaveLength(1);
    expect(txClears[0].sql).not.toMatch(/createdAt/);
    expect(txClears[0].values).toEqual([1, 501]);
    // vínculo lido pela tx, restrito aos ids do lote
    const txLinkReads = tx.captacaoAgendamento.findMany.mock.calls.filter(([a]: any) => a?.select?.ticketId);
    expect(txLinkReads.map(([a]: any) => a.where)).toEqual([{ id: { in: [1, 2] }, ticketId: { not: null } }]);
    // no client global só a limpeza por idade (com corte), nunca a da anonimização
    for (const q of clearsOf()) expect(q.sql).toMatch(/"createdAt" < \?/);
  });

  it("limpeza por idade: mais de 1000 senhas vinculadas viram lotes de até 1000 (sem repetidos) e a contagem soma os lotes", async () => {
    const linked = Array.from({ length: 2101 }, (_, i) => ({
      ...withTicket(person(i + 1, new Date(NOW.getTime() + DAY)), 10_000 + (i % 2100)), // último repete o 1º ticket
      anonymizedAt: NOW,
    }));
    prismaMock = fakeDb(linked, [], []);
    prismaMock.$executeRaw.mockResolvedValueOnce(1000).mockResolvedValueOnce(7).mockResolvedValueOnce(0);
    const r = await runRetention(NOW);
    expect(r.ticketNamesCleared).toBe(1007);
    const qs = clearsOf();
    expect(qs.map((q: any) => q.values.length - 2)).toEqual([1000, 1000, 100]);
    for (const q of qs) {
      expect(q.sql).toMatch(/"customer_name" IS NOT NULL\s+AND "createdAt" < \?/);
      expect(q.values[0]).toEqual(new Date(NOW.getTime() - DAY));
    }
    const ids = qs.flatMap((q: any) => q.values.slice(2));
    expect(new Set(ids).size).toBe(2100);
    // a leitura de vínculos para a limpeza por idade não filtra por agendamento (todas as senhas de agendados)
    const ageRead = prismaMock.captacaoAgendamento.findMany.mock.calls.filter(([a]: any) => a?.select?.ticketId && !a.where.id);
    expect(ageRead).toHaveLength(1);
    expect(ageRead[0][0].where).toEqual({ ticketId: { not: null } });
  });

  it("limpeza por idade sem senhas vinculadas não roda UPDATE", async () => {
    prismaMock = fakeDb([], [], []);
    const r = await runRetention(NOW);
    expect(r.ticketNamesCleared).toBe(0);
    expect(clearsOf()).toEqual([]);
  });
});

describe("prazos próprios: respostas, confirmações e auditoria", () => {
  it("respostas (dado de saúde) somem CAPTACAO_ANSWERS_RETENTION_DAYS após o horário, sem anonimizar o cadastro", async () => {
    const eightDays = person(1, new Date(NOW.getTime() - 8 * DAY));
    const sixDays = person(2, new Date(NOW.getTime() - 6 * DAY));
    const respostas = [{ agendamentoId: 1 }, { agendamentoId: 2 }];
    prismaMock = fakeDb([eightDays, sixDays], respostas, []);
    const r = await runRetention(NOW);
    expect(r).toMatchObject({ anonymized: 0, respostasDeleted: 1 });
    expect(respostas).toEqual([{ agendamentoId: 2 }]);
    expect(eightDays.donorEmail).toBe("maria@example.com");

    process.env.CAPTACAO_ANSWERS_RETENTION_DAYS = "3";
    expect((await runRetention(NOW)).respostasDeleted).toBe(1);
    expect(respostas).toEqual([]);
  });

  it("confirmação perde o corpo (token) quando o horário passa ou o agendamento sai de AGENDADO; futura ativa fica", async () => {
    const past = person(1, new Date(NOW.getTime() - DAY));
    const future = person(2, new Date(NOW.getTime() + DAY));
    const cancelled = { ...person(3, new Date(NOW.getTime() + DAY)), status: "CANCELADO" };
    const outbox = [
      mail(40, 1, "PENDING"),
      mail(41, 1, "SENDING"),
      mail(42, 2, "PENDING"),
      mail(43, 3, "FAILED"),
      mail(44, 3, "PENDING", { kind: "CANCELLATION" }),
    ];
    prismaMock = fakeDb([past, future, cancelled], [], outbox);
    const r = await runRetention(NOW);
    expect(r.outboxCleared).toBe(2);
    expect(outbox[0]).toMatchObject({ status: "FAILED", lastError: "EXPIRED", toEmail: "maria@example.com", subject: null, textBody: null, htmlBody: null });
    expect(outbox[1]).toMatchObject({ status: "SENDING", htmlBody: "h" });
    expect(outbox[2]).toMatchObject({ status: "PENDING", htmlBody: "h" });
    expect(outbox[3]).toMatchObject({ status: "FAILED", htmlBody: null, toEmail: "maria@example.com" });
    expect(outbox[4]).toMatchObject({ status: "PENDING", htmlBody: "h" });
  });

  it("trilha de auditoria apagada após CAPTACAO_AUDIT_RETENTION_DAYS (padrão 365)", async () => {
    prismaMock = fakeDb([], [], []);
    prismaMock.captacaoAuditLog.deleteMany.mockResolvedValue({ count: 4 });
    expect((await runRetention(NOW)).auditDeleted).toBe(4);
    expect(prismaMock.captacaoAuditLog.deleteMany).toHaveBeenCalledWith({ where: { at: { lt: new Date(NOW.getTime() - 365 * DAY) } } });
    process.env.CAPTACAO_AUDIT_RETENTION_DAYS = "30";
    await runRetention(NOW);
    expect(prismaMock.captacaoAuditLog.deleteMany).toHaveBeenLastCalledWith({ where: { at: { lt: new Date(NOW.getTime() - 30 * DAY) } } });
  });
});

describe("double opt-in: pendentes vencidos", () => {
  const pending = (id: number, expiresInMs: number): Row => ({
    ...person(id, new Date(NOW.getTime() + DAY)),
    status: "PENDENTE_CONFIRMACAO",
    confirmExpiresAt: new Date(NOW.getTime() + expiresInMs),
  });

  it("runPendingExpiry: vencido vira EXPIRADO e é anonimizado na hora (respostas e e-mails); no prazo fica; idempotente", async () => {
    const expired = pending(1, -1);
    const valid = pending(2, 60_000);
    const respostas = [{ agendamentoId: 1 }, { agendamentoId: 2 }];
    const outbox = [
      mail(50, 1, "PENDING", { kind: "CONFIRMATION_REQUEST" }),
      mail(51, 2, "PENDING", { kind: "CONFIRMATION_REQUEST" }),
    ];
    prismaMock = fakeDb([expired, valid], respostas, outbox);

    expect(await runPendingExpiry(NOW)).toEqual({ expired: 1, anonymized: 1, quotaDeleted: 0, donorCodesDeleted: 0 });
    expect(expired).toMatchObject({ status: "EXPIRADO", donorName: "Anonimizado", donorEmail: null, donorCpf: null, ipHash: null });
    expect(respostas).toEqual([{ agendamentoId: 2 }]);
    expect(outbox[0]).toMatchObject({ status: "FAILED", lastError: "RETENTION", toEmail: null, htmlBody: null });
    expect(valid).toMatchObject({ status: "PENDENTE_CONFIRMACAO", donorEmail: "maria@example.com" });
    expect(outbox[1]).toMatchObject({ status: "PENDING", htmlBody: "h" });

    expect(await runPendingExpiry(NOW)).toEqual({ expired: 0, anonymized: 0, quotaDeleted: 0, donorCodesDeleted: 0 });
    // A anonimização NÃO toca no orçamento de e-mail (o teto por destinatário não zera ao apagar os dados)
    expect(prismaMock.captacaoEmailQuota.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.captacaoEmailQuota.deleteMany.mock.calls.every((c: any) => Object.keys(c[0].where).join() === "createdAt")).toBe(true);
  });

  it("orçamento de e-mail: só o que tem mais de 48 h é apagado, na varredura de pendentes (5 min)", async () => {
    prismaMock = fakeDb([], [], []);
    prismaMock.captacaoEmailQuota.deleteMany.mockResolvedValue({ count: 7 });
    expect((await runPendingExpiry(NOW)).quotaDeleted).toBe(7);
    expect(EMAIL_QUOTA_RETENTION_HOURS).toBe(48);
    expect(prismaMock.captacaoEmailQuota.deleteMany).toHaveBeenCalledWith({ where: { createdAt: { lt: new Date(NOW.getTime() - 48 * 60 * 60_000) } } });
  });

  it("pedido de confirmação perde o corpo quando o prazo vence ou o agendamento já foi confirmado", async () => {
    const expired = pending(1, -1);
    const valid = pending(2, 60_000);
    const confirmed = { ...person(3, new Date(NOW.getTime() + DAY)), status: "AGENDADO" };
    const outbox = [
      mail(60, 1, "FAILED", { kind: "CONFIRMATION_REQUEST" }),
      mail(61, 2, "PENDING", { kind: "CONFIRMATION_REQUEST" }),
      mail(62, 3, "SENT", { kind: "CONFIRMATION_REQUEST" }),
      mail(63, 3, "PENDING"),
    ];
    prismaMock = fakeDb([expired, valid, confirmed], [], outbox);
    await runRetention(NOW);
    expect(outbox[0]).toMatchObject({ htmlBody: null });
    expect(outbox[1]).toMatchObject({ status: "PENDING", htmlBody: "h" });
    expect(outbox[2]).toMatchObject({ htmlBody: null });
    // CONFIRMATION de agendamento confirmado e futuro continua
    expect(outbox[3]).toMatchObject({ status: "PENDING", htmlBody: "h" });
  });

  it("startRetentionJob varre os pendentes a cada PENDING_SWEEP_INTERVAL_MS (sem esperar a rodada diária)", async () => {
    vi.useFakeTimers({ now: NOW });
    prismaMock = createPrismaMock();
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValue({ count: 2 });
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([]);
    const handle = startRetentionJob(RETENTION_INTERVAL_MS, RETENTION_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(PENDING_SWEEP_INTERVAL_MS);
    expect(prismaMock.captacaoAgendamento.updateMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.captacaoAgendamento.updateMany.mock.calls[0][0]).toEqual({
      where: { status: "PENDENTE_CONFIRMACAO", confirmExpiresAt: { lte: new Date(NOW.getTime() + PENDING_SWEEP_INTERVAL_MS) } },
      data: { status: "EXPIRADO" },
    });
    expect(console.info).toHaveBeenCalledWith(expect.stringContaining("pendentes expirados=2"));
    await vi.advanceTimersByTimeAsync(PENDING_SWEEP_INTERVAL_MS);
    expect(prismaMock.captacaoAgendamento.updateMany).toHaveBeenCalledTimes(2);

    prismaMock.captacaoAgendamento.updateMany.mockRejectedValueOnce(Object.assign(new Error("maria@example.com"), { code: "P1001" }));
    await vi.advanceTimersByTimeAsync(PENDING_SWEEP_INTERVAL_MS);
    const logged = (console.error as any).mock.calls.flat().join(" ");
    expect(logged).toContain("P1001");
    expect(logged).not.toContain("maria@");
    await handle.stop();
  });
});

/** Chamadas $executeRaw que gravam no contador agregado das respostas de meta. */
const aggregateCalls = () =>
  prismaMock.$executeRaw.mock.calls.map((c: any) => Array.from(c[0]).join("?")).filter((q: string) => q.includes("captacao_campanha_meta_contagem"));

describe("respostas de meta: agregação só na retenção automática (LGPD)", () => {
  it("runRetention (keepAggregate true) soma COMPARECEU no contador e apaga as linhas; DELETE ... RETURNING + UPSERT num só comando", async () => {
    const old = person(1, new Date(NOW.getTime() - 91 * DAY));
    prismaMock = fakeDb([old], [], []);
    await runRetention(NOW, 90);
    const agg = aggregateCalls();
    expect(agg).toHaveLength(1);
    expect(agg[0]).toMatch(/DELETE FROM "captacao_agendamento_metas" m/);
    expect(agg[0]).toMatch(/a\."status" = 'COMPARECEU'/);
    expect(agg[0]).toMatch(/RETURNING g\."campanha_id"/);
    expect(agg[0]).toMatch(/DO UPDATE SET "qtd" = c\."qtd" \+ EXCLUDED\."qtd"/);
    // o que sobra (outros status, ou nada) é apagado sem somar, depois da agregação
    expect(prismaMock.captacaoAgendamentoMeta.deleteMany).toHaveBeenCalledWith({ where: { agendamentoId: { in: [1] } } });
    expect(prismaMock.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.captacaoAgendamentoMeta.deleteMany.mock.invocationCallOrder[0]);
  });

  it("pendente EXPIRADO (runPendingExpiry) descarta as respostas SEM agregar", async () => {
    const expired = { ...person(1, new Date(NOW.getTime() + DAY)), status: "PENDENTE_CONFIRMACAO", confirmExpiresAt: new Date(NOW.getTime() - 1) };
    prismaMock = fakeDb([expired], [], []);
    await runPendingExpiry(NOW);
    expect(aggregateCalls()).toEqual([]);
    expect(prismaMock.captacaoAgendamentoMeta.deleteMany).toHaveBeenCalledWith({ where: { agendamentoId: { in: [1] } } });
  });

  it("anonimização pelo admin a pedido do titular (anonymizeAppointmentNow) descarta SEM agregar, mesmo COMPARECEU", async () => {
    const row = { ...person(7, new Date(NOW.getTime() - 5 * DAY)), status: "COMPARECEU" };
    prismaMock = fakeDb([row], [], []);
    expect(await anonymizeAppointmentNow(7, NOW)).toEqual({ anonymizedNow: true });
    expect(aggregateCalls()).toEqual([]);
    expect(prismaMock.captacaoAgendamentoMeta.deleteMany).toHaveBeenCalledWith({ where: { agendamentoId: { in: [7] } } });
  });

  it("sem ids não toca em nada", async () => {
    prismaMock = fakeDb([], [], []);
    await runRetention(NOW, 90);
    expect(aggregateCalls()).toEqual([]);
    expect(prismaMock.captacaoAgendamentoMeta.deleteMany).not.toHaveBeenCalled();
  });
});

describe("convite da campanha no outbox: TTL curto", () => {
  const invite = (id: number, status: string, hoursAgo: number, extra: Partial<Outbox> = {}): Outbox =>
    mail(id, null, status, { kind: "CAMPAIGN_INVITE", createdAt: new Date(NOW.getTime() - hoursAgo * 60 * 60_000), toEmail: "parceiro@example.com", ...extra });

  it("TTL de 48 h (24-72 h): vencido e não enviado vira FAILED/EXPIRED e perde destinatário, assunto e corpo; recente, SENDING e outros tipos ficam", async () => {
    expect(CAMPAIGN_INVITE_TTL_HOURS).toBe(48);
    const outbox = [
      invite(1, "PENDING", 49),
      invite(2, "PENDING", 47),
      invite(3, "SENDING", 60),
      invite(4, "SKIPPED", 50, { subject: null, textBody: null, htmlBody: null }),
      invite(5, "SENT", 50, { subject: null, textBody: null, htmlBody: null }),
      mail(6, null, "PENDING", { kind: "CONFIRMATION", createdAt: new Date(NOW.getTime() - 60 * 60 * 60_000) }),
    ];
    prismaMock = fakeDb([], [], outbox);
    await runPendingExpiry(NOW);
    expect(outbox[0]).toMatchObject({ status: "FAILED", lastError: "EXPIRED", toEmail: null, subject: null, textBody: null, htmlBody: null });
    expect(outbox[1]).toMatchObject({ status: "PENDING", toEmail: "parceiro@example.com", htmlBody: "h" });
    expect(outbox[2]).toMatchObject({ status: "SENDING", toEmail: "parceiro@example.com", htmlBody: "h" });
    expect(outbox[3]).toMatchObject({ toEmail: null }); // SKIPPED: sai o destinatário que restava
    expect(outbox[4]).toMatchObject({ status: "SENT", toEmail: null });
    expect(outbox[5]).toMatchObject({ status: "PENDING", htmlBody: "h" }); // outro tipo: não é desta varredura
    // idempotente
    const before = JSON.stringify(outbox);
    await runPendingExpiry(NOW);
    expect(JSON.stringify(outbox)).toBe(before);
  });
});

describe("anonymizeAppointmentNow", () => {
  it("anonimiza o agendamento pedido (mesma limpeza) e é idempotente", async () => {
    const row = person(7, new Date(NOW.getTime() + 5 * DAY));
    const respostas = [{ agendamentoId: 7 }];
    const outbox = [mail(30, 7, "FAILED")];
    prismaMock = fakeDb([row], respostas, outbox);
    expect(await anonymizeAppointmentNow(7, NOW)).toEqual({ anonymizedNow: true });
    expect(row.donorName).toBe("Anonimizado");
    expect(respostas).toEqual([]);
    expect(outbox[0]).toMatchObject({ toEmail: null, htmlBody: null, status: "FAILED" });
    expect(await anonymizeAppointmentNow(7, NOW)).toEqual({ anonymizedNow: false });
  });
});

describe("startRetentionJob", () => {
  it("1ª rodada após o atraso, depois a cada 24 h; timers unref; sem sobreposição; stop limpa", async () => {
    vi.useFakeTimers({ now: NOW });
    let release: () => void = () => {};
    prismaMock = createPrismaMock();
    // Candidatos à anonimização seguram a rodada; a leitura das senhas vinculadas (select ticketId) responde na hora.
    prismaMock.captacaoAgendamento.findMany.mockImplementation((args: any) =>
      args?.select?.ticketId ? Promise.resolve([]) : new Promise((r) => { release = () => r([]); }),
    );
    const rounds = () => prismaMock.captacaoAgendamento.findMany.mock.calls.filter(([a]: any) => !a?.select?.ticketId).length;
    prismaMock.captacaoEmailOutbox.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.captacaoEmailOutbox.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.captacaoResposta.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.captacaoAuditLog.deleteMany.mockResolvedValue({ count: 3 });

    const handle = startRetentionJob(RETENTION_INTERVAL_MS, 1000, RETENTION_INTERVAL_MS * 10);
    expect(rounds()).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(rounds()).toBe(1);
    await vi.advanceTimersByTimeAsync(RETENTION_INTERVAL_MS); // ainda rodando: ignorado
    expect(rounds()).toBe(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    // confirmações vencidas (1) + criados antes do corte (1); auditoria vencida apagada
    expect(console.info).toHaveBeenCalledWith(expect.stringContaining("outboxLimpos=2"));
    expect(console.info).toHaveBeenCalledWith(expect.stringContaining("auditoriaApagada=3"));
    await vi.advanceTimersByTimeAsync(RETENTION_INTERVAL_MS);
    expect(rounds()).toBe(2);
    release();
    await handle.stop();
    await vi.advanceTimersByTimeAsync(RETENTION_INTERVAL_MS * 2);
    expect(rounds()).toBe(2);
  });

  it("erro vai para o log só com o código", async () => {
    vi.useFakeTimers({ now: NOW });
    prismaMock = createPrismaMock();
    prismaMock.captacaoAgendamento.findMany.mockRejectedValue(Object.assign(new Error("maria@example.com"), { code: "P1001" }));
    const handle = startRetentionJob(RETENTION_INTERVAL_MS, 10);
    await vi.advanceTimersByTimeAsync(10);
    await handle.stop();
    const logged = (console.error as any).mock.calls.flat().join(" ");
    expect(logged).toContain("falha (empresa 1): P1001");
    expect(logged).not.toContain("maria@");
  });
});

describe("cadastro de doador: códigos de recuperação", () => {
  it("a varredura apaga códigos vencidos e limpa o corpo do e-mail com o código; o cadastro em si NÃO tem prazo", async () => {
    prismaMock = fakeDb([], [], []);
    prismaMock.captacaoDoadorCodigo.deleteMany.mockResolvedValue({ count: 4 });
    expect((await runPendingExpiry(NOW)).donorCodesDeleted).toBe(4);
    expect(prismaMock.captacaoDoadorCodigo.deleteMany).toHaveBeenCalledWith({ where: { expiresAt: { lt: NOW } } });
    const stale = prismaMock.captacaoEmailOutbox.updateMany.mock.calls.map((c: any) => c[0].where);
    expect(stale.some((w: any) => w.kind === "DONOR_RECOVERY_CODE")).toBe(true);
    expect(prismaMock.captacaoDoador.deleteMany).not.toHaveBeenCalled();
  });

  it("e-mail de código parado além da validade (10 min) vira FAILED/EXPIRED e perde o corpo; SENDING em curso é poupado", async () => {
    prismaMock = fakeDb([], [], []);
    prismaMock.captacaoDoadorCodigo.deleteMany.mockResolvedValue({ count: 0 });
    await runPendingExpiry(NOW);
    const calls = prismaMock.captacaoEmailOutbox.updateMany.mock.calls.map((c: any) => c[0]).filter((a: any) => a.where.kind === "DONOR_RECOVERY_CODE");
    const cutoff = new Date(NOW.getTime() - 10 * 60_000);
    expect(calls).toHaveLength(2);
    expect(calls[0].where).toMatchObject({ status: "PENDING", createdAt: { lt: cutoff } });
    expect(calls[0].data).toMatchObject({ status: "FAILED", lastError: "EXPIRED" });
    expect(calls[1].where).toMatchObject({ status: { not: "SENDING" }, createdAt: { lt: cutoff } });
    // B6: destinatário (to_email) some junto com o corpo
    expect(calls[1].data).toMatchObject({ toEmail: null, subject: null, textBody: null, htmlBody: null });
    // Só e-mails de código: a limpeza não pode atingir confirmações de agendamento.
    for (const c of calls) expect(c.where.kind).toBe("DONOR_RECOVERY_CODE");
  });
});
