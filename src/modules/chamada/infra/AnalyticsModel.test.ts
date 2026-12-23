import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createPrismaMock } from "../../../test/prismaMock.ts";

const dbMock = createPrismaMock();
vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => dbMock }));

const { AnalyticsModel, isMissingEventsTable, isMissingTable } = await import("./AnalyticsModel.ts");
const { parseFilters } = await import("../domain/analytics/filters.ts");

const schema = readFileSync(resolve(process.cwd(), "prisma/schema.prisma"), "utf8");
const migration = readFileSync(resolve(process.cwd(), "prisma/migrations_archive/20261020000001_analytics_events/migration.sql"), "utf8");
const source = readFileSync(resolve(process.cwd(), "src/modules/chamada/infra/AnalyticsModel.ts"), "utf8");

function block(model: string) {
  return schema.match(new RegExp(`model ${model} \\{([\\s\\S]*?)\\n\\}`))![1];
}

/** Colunas físicas de um model (respeitando @map). */
function columns(model: string): Set<string> {
  const out = new Set<string>();
  for (const line of block(model).split("\n")) {
    const t = line.trim();
    const m = t.match(/^(\w+)\s+([\w?[\]]+)\s*(.*)$/);
    if (!m || t.startsWith("@@") || t.startsWith("//") || t.startsWith("///")) continue;
    if (/^[A-Z]/.test(m[2]) && !["String", "Int", "BigInt", "DateTime", "Boolean", "Json"].some((p) => m[2].startsWith(p))) continue;
    const map = m[3].match(/@map\("([^"]+)"\)/);
    out.add(map ? map[1] : m[1]);
  }
  return out;
}

const filters = (q: Record<string, string> = {}) => {
  const r = parseFilters({ from: "2026-10-01", to: "2026-10-07", ...q }, { now: new Date("2026-10-19T12:00:00Z") });
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.value;
};

const sqlOf = (call: unknown[]) => call[0] as { sql: string; values: unknown[] };

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.$queryRaw.mockResolvedValue([]);
  dbMock.$executeRaw.mockResolvedValue(0);
});

describe("SQL de AnalyticsModel x schema.prisma / migration", () => {
  it("ticket_events do schema == migration (colunas, FK cascade e índices com os mesmos nomes)", () => {
    expect(schema).toMatch(/@@map\("ticket_events"\)/);
    const cols = columns("TicketEvent");
    for (const c of ["id", "ticket_id", "event_type", "occurred_at", "room_id", "operator_id", "from_status", "to_status", "step", "reason"]) {
      expect(cols.has(c), c).toBe(true);
      expect(migration).toContain(`"${c}"`);
    }
    expect(migration).toMatch(/CREATE TABLE IF NOT EXISTS "ticket_events"/);
    expect(migration).toMatch(/BIGSERIAL/);
    expect(migration).toMatch(/TIMESTAMPTZ\(3\)/);
    expect(migration).toMatch(/ON DELETE CASCADE/);
    expect(migration).toMatch(/EXCEPTION WHEN duplicate_object/);
    for (const idx of [
      "ticket_events_ticket_id_occurred_at_idx", "ticket_events_event_type_occurred_at_idx", "tickets_unit_id_createdAt_idx",
      "tickets_createdAt_idx", "tickets_finished_at_idx", "tickets_called_at_idx", "tickets_operator_id_idx",
    ]) {
      expect(schema, idx).toContain(`map: "${idx}"`);
      expect(migration, idx).toMatch(new RegExp(`CREATE INDEX IF NOT EXISTS "${idx}"`));
    }
    expect(migration).not.toMatch(/INSERT INTO "ticket_events"/); // sem backfill inventado
  });

  it("toda coluna de tickets/ticket_events/services citada no SQL existe no schema", () => {
    const t = columns("Ticket");
    const e = columns("TicketEvent");
    const s = columns("Service");
    expect(t.has("createdAt")).toBe(true); // sem @map: camelCase entre aspas
    const used = (alias: string) =>
      [...source.matchAll(new RegExp(`\\b${alias}\\.(?:"(\\w+)"|(\\w+))`, "g"))].map((m) => m[1] ?? m[2]);
    const ticketCols = used("t").filter((c) => !["id"].includes(c));
    expect(ticketCols.length).toBeGreaterThan(5);
    for (const c of new Set(ticketCols)) expect(t.has(c), `tickets.${c}`).toBe(true);
    for (const c of new Set(used("e"))) expect(e.has(c), `ticket_events.${c}`).toBe(true);
    for (const c of new Set(used("s"))) expect(s.has(c), `services.${c}`).toBe(true);
  });

  it("nunca usa $queryRawUnsafe/executeRawUnsafe nem Prisma.raw", () => {
    expect(source).not.toMatch(/RawUnsafe/);
    expect(source).not.toMatch(/Prisma\.raw/);
  });
});

describe("AnalyticsModel.fetchCohort", () => {
  it("parametriza filtros (sem interpolar valores no texto) e aplica statement_timeout local", async () => {
    await AnalyticsModel.fetchCohort(
      filters({ unitId: "2", serviceId: "3", priority: "priority", priorityType: "x'; DROP TABLE tickets;--", status: "finished,absent", operatorId: "9", hourFrom: "8", hourTo: "17" }),
      filters({ unitId: "2" }), true
    );
    const q = sqlOf(dbMock.$queryRaw.mock.calls[0]);
    expect(q.sql).not.toContain("DROP TABLE");
    expect(q.values).toContain("x'; DROP TABLE tickets;--");
    expect(q.values).toEqual(expect.arrayContaining([2, 3, 9, "finished", "absent", 8, 17, "America/Sao_Paulo"]));
    expect(q.sql).toContain("is_priority = true");
    expect(q.sql).toContain("LEFT JOIN LATERAL");
    expect(q.sql).toContain('"createdAt"');
    expect(dbMock.$executeRaw).toHaveBeenCalledTimes(1);
    expect((dbMock.$executeRaw.mock.calls[0][0] as string[]).join("")).toContain("statement_timeout");
  });

  it("fronteiras do período: texto naive em UTC (00:00 BRT = 03:00Z) com cast ::timestamp", async () => {
    const f = filters({ from: "2026-10-19", to: "2026-10-19" });
    await AnalyticsModel.fetchCohort(f, f, true);
    const q = sqlOf(dbMock.$queryRaw.mock.calls[0]);
    expect(q.values).toContain("2026-10-19 03:00:00.000");
    expect(q.values).toContain("2026-10-20 03:00:00.000");
    expect(q.sql).toContain("::timestamp");
  });

  it("traz o nome da unidade na mesma consulta (LEFT JOIN units com escopo de empresa, sem N+1)", async () => {
    const f = filters();
    await AnalyticsModel.fetchCohort(f, f, true);
    const q = sqlOf(dbMock.$queryRaw.mock.calls[0]);
    expect(q.sql).toContain("LEFT JOIN units u ON u.id = t.unit_id AND u.empresa_operadora_id =");
    expect(q.sql).toContain('u.name AS "unitName"');
    expect(dbMock.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it("fallback sem eventos não referencia ticket_events", async () => {
    const f = filters();
    await AnalyticsModel.fetchCohort(f, f, false);
    expect(sqlOf(dbMock.$queryRaw.mock.calls[0]).sql).not.toContain("ticket_events");
  });

  it("trunca acima do limite e sinaliza", async () => {
    const f = filters();
    const rows = Array.from({ length: 250_001 }, (_, i) => ({ id: i, ticketNumber: "A", serviceId: 1, serviceName: "S", unitId: 1, isPriority: false, status: "waiting", createdAt: new Date(), hasEvents: false }));
    dbMock.$queryRaw.mockResolvedValue(rows);
    const r = await AnalyticsModel.fetchCohort(f, f, true);
    expect(r.truncated).toBe(true);
    expect(r.rows).toHaveLength(250_000);
  });
});

describe("toCohortRow (fonte por ticket, nunca misturada)", () => {
  const base = {
    id: "5", ticketNumber: "A1", serviceId: 1, serviceName: "S", serviceSlaMinutes: null, unitId: 1, isPriority: 1, status: "finished",
    createdAt: new Date("2026-10-19T13:00:00Z"), calledAt: new Date("2026-10-19T14:00:00Z"), eventCalledAt: new Date("2026-10-19T13:05:00Z"),
    startedAt: null, finishedAt: null, workflowId: null, currentStep: null,
  };

  it("com eventos: usa a 1ª chamada do evento (recall que sobrescreveu called_at é ignorado)", () => {
    const r = AnalyticsModel.toCohortRow({ ...base, hasEvents: true });
    expect(r.firstCalledAt).toEqual(base.eventCalledAt);
    expect(r.hasEvents).toBe(true);
    expect(r.id).toBe(5);
  });

  it("com eventos mas sem 'called' e com called_at: fallback para o campo da senha (calledFromTicket)", () => {
    const r = AnalyticsModel.toCohortRow({ ...base, hasEvents: true, eventCalledAt: null });
    expect(r.firstCalledAt).toEqual(base.calledAt);
    expect(r.calledFromTicket).toBe(true);
  });

  it("com eventos, sem 'called' e sem called_at: não chamada", () => {
    expect(AnalyticsModel.toCohortRow({ ...base, hasEvents: true, eventCalledAt: null, calledAt: null }).firstCalledAt).toBeNull();
  });

  it("firstStartedAt: evento 'started' tem prioridade; fallback tickets.started_at", () => {
    const ev = new Date("2026-10-19T13:10:00Z");
    const tk = new Date("2026-10-19T15:00:00Z");
    expect(AnalyticsModel.toCohortRow({ ...base, hasEvents: true, eventStartedAt: ev, startedAt: tk }).firstStartedAt).toEqual(ev);
    expect(AnalyticsModel.toCohortRow({ ...base, hasEvents: true, eventStartedAt: null, startedAt: tk }).firstStartedAt).toEqual(tk);
  });

  it("mapeia unitName (null quando a unidade não existe mais)", () => {
    expect(AnalyticsModel.toCohortRow({ ...base, hasEvents: false, unitName: "Unidade Centro" }).unitName).toBe("Unidade Centro");
    expect(AnalyticsModel.toCohortRow({ ...base, hasEvents: false, unitName: null }).unitName).toBeNull();
  });

  it("sem eventos: usa tickets.called_at", () => {
    const r = AnalyticsModel.toCohortRow({ ...base, hasEvents: false });
    expect(r.firstCalledAt).toEqual(base.calledAt);
  });
});

describe("demanda e utilitários", () => {
  it("issued usa createdAt; called/finished unem eventos + fallback de tickets sem evento 'created'", async () => {
    const f = filters({ hourFrom: "8", hourTo: "18" });
    dbMock.$queryRaw.mockResolvedValue([{ dow: 1, hour: 9, count: 3n }]);
    expect(await AnalyticsModel.fetchDemand(f, "issued", true)).toEqual([{ dow: 1, hour: 9, count: 3 }]);
    expect(sqlOf(dbMock.$queryRaw.mock.calls[0]).sql).not.toContain("ticket_events");

    await AnalyticsModel.fetchDemand(f, "called", true);
    const called = sqlOf(dbMock.$queryRaw.mock.calls[1]);
    expect(called.sql).toContain("UNION ALL");
    expect(called.sql).toContain("e.event_type =");
    expect(called.sql).toContain("NOT EXISTS");
    expect(called.values).toContain("called");
    expect(called.sql).toContain("t.called_at");

    await AnalyticsModel.fetchDemand(f, "finished", false);
    const fin = sqlOf(dbMock.$queryRaw.mock.calls[2]);
    expect(fin.sql).not.toContain("ticket_events");
    expect(fin.sql).toContain("t.finished_at");
  });

  it("eventsSince e existência de serviços/unidades", async () => {
    dbMock.$queryRaw.mockResolvedValue([{ since: new Date("2026-10-20T00:00:00Z") }]);
    expect(await AnalyticsModel.eventsSince()).toEqual(new Date("2026-10-20T00:00:00Z"));
    expect(await AnalyticsModel.existingServiceIds([])).toEqual(new Set());
  });

  it("isMissingEventsTable reconhece 42P01", () => {
    expect(isMissingEventsTable({ code: "P2010", meta: { code: "42P01" } })).toBe(true);
    expect(isMissingEventsTable(new Error('relation "ticket_events" does not exist'))).toBe(true);
    expect(isMissingEventsTable(new Error("timeout"))).toBe(false);
  });
});

describe("isMissingTable (generalizado)", () => {
  it("reconhece 42P01 via meta.code ou texto", () => {
    expect(isMissingTable({ code: "P2010", meta: { code: "42P01" } }, "operator_directory")).toBe(true);
    expect(isMissingTable(new Error('relation "operator_directory" does not exist'), "operator_directory")).toBe(true);
    expect(isMissingTable({ meta: { message: 'relation "public.operator_directory" does not exist' } }, "operator_directory")).toBe(true);
    expect(isMissingTable(new Error("timeout"), "operator_directory")).toBe(false);
    expect(isMissingTable(null, "x")).toBe(false);
  });

  it("quando a mensagem nomeia OUTRA relação, não mascara; isMissingEventsTable delega", () => {
    const e = { code: "P2010", meta: { code: "42P01", message: 'relation "ticket_events" does not exist' } };
    expect(isMissingTable(e, "operator_directory")).toBe(false);
    expect(isMissingEventsTable(e)).toBe(true);
  });
});

describe("customer_name na coorte", () => {
  it("fetchCohort seleciona t.customer_name e toCohortRow mapeia (null se ausente)", async () => {
    const f = filters();
    await AnalyticsModel.fetchCohort(f, f, false);
    expect(sqlOf(dbMock.$queryRaw.mock.calls[0]).sql).toContain('t.customer_name AS "customerName"');
    const base = { id: 1, ticketNumber: "A", serviceId: 1, serviceName: "S", unitId: 1, isPriority: false, status: "waiting", createdAt: new Date(), hasEvents: false };
    expect(AnalyticsModel.toCohortRow({ ...base, customerName: "Ana" }).customerName).toBe("Ana");
    expect(AnalyticsModel.toCohortRow({ ...base, customerName: null }).customerName).toBeNull();
    expect(AnalyticsModel.toCohortRow(base).customerName).toBeNull();
  });
});

describe("fetchTimelineEvents", () => {
  it("mesma população da coorte, sem operatorId, só tickets com 'created', limite nos tickets e ordenação estável", async () => {
    const f = filters({ unitId: "2", operatorId: "9", priority: "priority" });
    await AnalyticsModel.fetchTimelineEvents(f, f);
    const q = sqlOf(dbMock.$queryRaw.mock.calls[0]);
    expect(q.sql).toContain('t."createdAt" >=');
    expect(q.sql).toContain("is_priority = true");
    expect(q.sql).not.toContain("operator_id =");
    expect(q.values).not.toContain(9);
    expect(q.values).toContain(2);
    expect(q.sql).toContain("event_type = 'created'");
    expect(q.values).toContain(250_001);
    expect(q.sql).toMatch(/ORDER BY e\.ticket_id ASC, e\.occurred_at ASC, e\.id ASC/);
    expect(dbMock.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it("toTimeline: converte tipos e, acima do limite, descarta o último ticket (createdAt,id) e sinaliza", () => {
    const ev = (id: number, ticketId: number, ms: number) => ({
      id: String(id), ticketId, workflowId: null, ticketCreatedAt: new Date(ms), eventType: "created",
      occurredAt: new Date(ms), operatorId: null, step: 1,
    });
    const small = AnalyticsModel.toTimeline([ev(1, 10, 1000), { ...ev(2, 10, 2000), workflowId: "3", operatorId: "7", eventType: "called" }]);
    expect(small.truncated).toBe(false);
    expect(small.events[1]).toMatchObject({ id: 2, ticketId: 10, workflowId: 3, operatorId: 7, eventType: "called" });

    const many = Array.from({ length: 250_001 }, (_, i) => ev(i + 1, i + 1, 1000 + i));
    const big = AnalyticsModel.toTimeline(many);
    expect(big.truncated).toBe(true);
    expect(big.events).toHaveLength(250_000);
    expect(big.events.some((e) => e.ticketId === 250_001)).toBe(false);
    const tie = Array.from({ length: 250_001 }, (_, i) => ev(i + 1, i + 1, 5000)); // empate: maior id cai
    expect(AnalyticsModel.toTimeline(tie).events.some((e) => e.ticketId === 250_001)).toBe(false);
  });
});

describe("fetchStepNames / fetchOperatorNames", () => {
  it("sem ids não consulta; com ids monta mapas de fluxo e etapa (etapa sem nome fica de fora)", async () => {
    expect((await AnalyticsModel.fetchStepNames([])).workflows.size).toBe(0);
    expect((await AnalyticsModel.fetchOperatorNames([])).size).toBe(0);
    expect(dbMock.$queryRaw).not.toHaveBeenCalled();
    dbMock.$queryRaw.mockResolvedValue([
      { workflowId: 1, workflowName: "Fluxo A", stepOrder: 1, stepName: "Triagem" },
      { workflowId: 1, workflowName: "Fluxo A", stepOrder: 2, stepName: null },
      { workflowId: 2, workflowName: "Fluxo B", stepOrder: null, stepName: null },
    ]);
    const r = await AnalyticsModel.fetchStepNames([1, 2]);
    expect(r.workflows.get(2)).toBe("Fluxo B");
    expect(r.steps.get("1:1")).toBe("Triagem");
    expect(r.steps.has("1:2")).toBe(false);
  });

  it("operator_directory: mapeia nomes; tabela ausente (42P01) => vazio; outro erro sobe", async () => {
    dbMock.$queryRaw.mockResolvedValueOnce([{ operatorId: 5, name: "Ana" }]);
    expect((await AnalyticsModel.fetchOperatorNames([5, 6])).get(5)).toBe("Ana");
    dbMock.$queryRaw.mockRejectedValueOnce({ code: "P2010", meta: { code: "42P01" } });
    expect((await AnalyticsModel.fetchOperatorNames([5])).size).toBe(0);
    dbMock.$queryRaw.mockRejectedValueOnce(new Error("timeout"));
    await expect(AnalyticsModel.fetchOperatorNames([5])).rejects.toThrow("timeout");
  });
});

describe("operator_directory: schema == migration", () => {
  it("model Prisma e migration idempotente batem (sem backfill)", () => {
    const m = readFileSync(resolve(process.cwd(), "prisma/migrations_archive/20261028000001_operator_directory/migration.sql"), "utf8");
    expect(schema).toMatch(/@@map\("operator_directory"\)/);
    for (const c of ["operator_id", "name", "updated_at"]) {
      expect(columns("OperatorDirectory").has(c), c).toBe(true);
      expect(m).toContain(`"${c}"`);
    }
    expect(m).toMatch(/CREATE TABLE IF NOT EXISTS "operator_directory"/);
    expect(m).toMatch(/PRIMARY KEY \("operator_id"\)/);
    expect(m).not.toMatch(/INSERT INTO/);
  });
});
