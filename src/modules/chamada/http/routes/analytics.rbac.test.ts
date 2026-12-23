import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";

// authMiddleware e requireAdmin REAIS; só o barramento (fetch) e a persistência são simulados.
const prismaMock: any = {
  $queryRaw: vi.fn(),
  $executeRaw: vi.fn(),
  $transaction: vi.fn(),
  systemSetting: { findMany: vi.fn(), upsert: vi.fn() },
  service: { findMany: vi.fn() },
  unit: { findMany: vi.fn() },
};

import "../../../../test/registerChamadaPermissions.ts";
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));

const analytics = (await import("./analytics.ts")).default;
const { clearAdminCache } = await import("../../../../platform/auth/providers/barramentoPermissions.ts");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const TOKEN = `h.${Buffer.from(JSON.stringify({ groups_ids: [3] })).toString("base64url")}.s`;

function stubBarramento(links: unknown[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).includes("/auth/validar")) return json({ user: { id: 7, groups_ids: [3] } });
      if (String(url).includes("/permissionsLinksGroups/byGroup/")) return json(links);
      return json({});
    })
  );
}

const operatorLinks = [{ id_application: 9, path: "/operator" }];
const adminLinks = [{ id_application: 9, path: "/admin" }];

const call = (method: string, path: string, opts: { token?: string | null; body?: unknown } = {}) => {
  const app = new Hono();
  app.route("/api/analytics", analytics);
  const token = opts.token === undefined ? TOKEN : opts.token;
  return app.request(`/api/analytics${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
};

const ENDPOINTS: Array<[string, string]> = [
  ["GET", "/kpis"], ["GET", "/timeseries"], ["GET", "/demand"], ["GET", "/sla"], ["GET", "/sla/steps"], ["GET", "/sla/operators"],
  ["GET", "/export?report=sla"], ["GET", "/targets"], ["PUT", "/targets"],
];

const T0 = new Date("2026-10-19T13:00:00Z");
const rawRow = (over: Record<string, unknown> = {}) => ({
  id: 1, ticketNumber: "=A001", serviceId: 1, serviceName: "Consulta", serviceSlaMinutes: 10, unitId: 1, isPriority: false,
  status: "finished", createdAt: T0, calledAt: null, eventCalledAt: new Date(T0.getTime() + 20 * 60_000),
  startedAt: new Date(T0.getTime() + 21 * 60_000), finishedAt: new Date(T0.getTime() + 31 * 60_000),
  workflowId: null, currentStep: null, hasEvents: true, customerName: "Maria Secreta", ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  clearAdminCache();
  process.env.URL_AUTH_BARRAMENTO = "http://barramento.local";
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  prismaMock.$transaction.mockImplementation(async (arg: any) => (Array.isArray(arg) ? Promise.all(arg) : arg(prismaMock)));
  prismaMock.$executeRaw.mockResolvedValue(0);
  prismaMock.systemSetting.findMany.mockResolvedValue([]);
  prismaMock.systemSetting.upsert.mockImplementation(async (a: any) => a);
  prismaMock.service.findMany.mockResolvedValue([{ id: 1, name: "Consulta", slaMinutes: 10 }]);
  prismaMock.unit.findMany.mockResolvedValue([{ id: 1 }]);
  prismaMock.$queryRaw.mockResolvedValue([]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("/api/analytics RBAC", () => {
  it("sem token: 401 em todos os endpoints", async () => {
    stubBarramento(adminLinks);
    for (const [m, p] of ENDPOINTS) expect((await call(m, p, { token: null })).status, `${m} ${p}`).toBe(401);
  });

  it("usuário sem /admin: 403 em todos os endpoints (sem consultar o banco)", async () => {
    stubBarramento(operatorLinks);
    for (const [m, p] of ENDPOINTS) {
      const res = await call(m, p, { body: m === "PUT" ? {} : undefined });
      expect(res.status, `${m} ${p}`).toBe(403);
      expect((await res.json()).error).toBe("Sem permissão para esta operação");
    }
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
    expect(prismaMock.systemSetting.upsert).not.toHaveBeenCalled();
  });

  it("admin: 200 em todos os endpoints", async () => {
    stubBarramento(adminLinks);
    for (const [m, p] of ENDPOINTS) {
      const res = await call(m, p, { body: m === "PUT" ? {} : undefined });
      expect(res.status, `${m} ${p}`).toBe(200);
    }
  });
});

describe("/api/analytics validação (400)", () => {
  beforeEach(() => stubBarramento(adminLinks));

  it.each([
    "/kpis?from=2026-13-01&to=2026-13-02",
    "/kpis?from=2026-10-10&to=2026-10-01",
    "/kpis?from=2024-01-01&to=2026-10-01",
    "/kpis?hourFrom=22&hourTo=2",
    "/kpis?priority=foo",
    "/kpis?unitId=abc",
    "/timeseries?granularity=year",
    "/demand?metric=foo",
    "/sla?pageSize=101",
    "/export?report=foo",
    "/export",
  ])("%s => 400 {error:'validation', issues[{path,message}]}", async (path) => {
    const res = await call("GET", path);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("validation");
    expect(body.issues[0]).toEqual({ path: expect.any(String), message: expect.any(String) });
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
  });
});

describe("/api/analytics endpoints", () => {
  beforeEach(() => stubBarramento(adminLinks));

  it("/kpis: contrato, cache privado, SLA com meta do Service, indisponíveis e fonte", async () => {
    prismaMock.$queryRaw.mockResolvedValue([rawRow(), rawRow({ id: 2, eventCalledAt: new Date(T0.getTime() + 5 * 60_000), ticketNumber: "A2" })]);
    const res = await call("GET", "/kpis?from=2026-10-19&to=2026-10-19");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body.meta).toMatchObject({ timezone: "America/Sao_Paulo", cohort: "emissao", source: "events", period: { from: "2026-10-19", to: "2026-10-19" } });
    const k = (key: string) => body.kpis.find((x: any) => x.key === key);
    expect(k("tickets_emitidos").value).toBe(2);
    expect(k("wait_avg").value).toBe(12.5);
    expect(k("sla_within_count").value).toBe(1); // 5min <= 10 ; 20 > 10
    expect(k("sla_breached_count").value).toBe(1);
    expect(k("rating_avg").status).toBe("indisponivel");
    expect(k("wait_avg").formula).toBeTruthy();
  });

  it("/kpis compare=previous: consulta 2 períodos e devolve previous/variationPct", async () => {
    prismaMock.$queryRaw.mockResolvedValue([rawRow()]);
    const body = await (await call("GET", "/kpis?from=2026-10-19&to=2026-10-19&compare=previous")).json();
    expect(body.meta.previousPeriod).toEqual({ from: "2026-10-18", to: "2026-10-18" });
    const e = body.kpis.find((x: any) => x.key === "tickets_emitidos");
    expect(e.previous).toBe(1);
    expect(e.variationPct).toBe(0);
  });

  it("fallback: sem a tabela ticket_events (42P01) usa tickets e sinaliza source=tickets", async () => {
    prismaMock.$queryRaw.mockImplementation(async (q: any) => {
      if (String(q?.sql).includes("ticket_events")) throw Object.assign(new Error("x"), { code: "P2010", meta: { code: "42P01" } });
      return [rawRow({ hasEvents: false, calledAt: new Date(T0.getTime() + 8 * 60_000) })];
    });
    const body = await (await call("GET", "/kpis?from=2026-10-19&to=2026-10-19")).json();
    expect(body.meta.source).toBe("tickets");
    expect(body.meta.eventsSince).toBeNull();
    expect(body.kpis.find((x: any) => x.key === "wait_avg").value).toBe(8);
  });

  it("erro inesperado do banco => 500 do errorHandler (não vaza como 400)", async () => {
    prismaMock.$queryRaw.mockRejectedValue(new Error("canceling statement due to statement timeout"));
    const res = await call("GET", "/kpis");
    expect(res.status).not.toBe(400);
    expect(res.status).toBeGreaterThanOrEqual(500);
  });

  it("/timeseries: preenche buckets vazios", async () => {
    prismaMock.$queryRaw.mockResolvedValue([rawRow()]);
    const body = await (await call("GET", "/timeseries?from=2026-10-18&to=2026-10-20&granularity=day")).json();
    expect(body.points.map((p: any) => [p.bucket, p.issued])).toEqual([["2026-10-18", 0], ["2026-10-19", 1], ["2026-10-20", 0]]);
  });

  it("/demand: grade 7x24 completa, totais, pico e chegadas x atendidas", async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ dow: 1, hour: 10, count: 4n }, { dow: 2, hour: 11, count: 1n }]);
    const body = await (await call("GET", "/demand?from=2026-10-19&to=2026-10-25&metric=issued")).json();
    expect(body.cells).toHaveLength(168);
    expect(body.max).toBe(4);
    expect(body.peak).toEqual({ dow: 1, hour: 10, count: 4 });
    expect(body.totalsByHour[10]).toBe(4);
    expect(body.totalsByDow[1]).toBe(4);
    expect(body.avgByDow[1]).toBe(4); // 1 segunda no período
    expect(body.arrivalsVsServed).toHaveLength(24);
  });

  it("/sla: summary, piores (nome do cliente só na tela) e paginação", async () => {
    prismaMock.$queryRaw.mockResolvedValue([
      rawRow({ id: 1 }), rawRow({ id: 2, eventCalledAt: new Date(T0.getTime() + 2 * 60_000) }),
      rawRow({ id: 3, eventCalledAt: new Date(T0.getTime() + 40 * 60_000) }),
    ]);
    const res = await call("GET", "/sla?from=2026-10-19&to=2026-10-19&page=1&pageSize=1");
    expect(res.headers.get("cache-control")).toBe("no-store"); // resposta carrega customerName (PII)
    const body = await res.json();
    expect(body.summary).toMatchObject({ evaluated: 3, within: 1, breached: 2, withinPct: 33.3 });
    // Agrupamentos e evolução na mesma escala 0..100 do summary (sem dupla conversão).
    expect(body.byService[0]).toMatchObject({ name: "Consulta", withinPct: 33.3 });
    expect(body.byUnit[0]).toMatchObject({ id: 1, withinPct: 33.3 });
    expect(body.evolution.find((e: any) => e.evaluated > 0).withinPct).toBe(33.3);
    expect(body.worst.total).toBe(2);
    expect(body.worst.items).toHaveLength(1);
    expect(body.worst.items[0]).toMatchObject({ ticketId: 3, excessMinutes: 30 });
    expect(body.worst.items[0].customerName).toBe("Maria Secreta"); // PII só na tela admin
    expect(body.distribution.reduce((s: number, d: any) => s + d.count, 0)).toBe(3);
  });

  it("/sla: customerName ausente vira null; o CSV do mesmo cenário continua sem o nome", async () => {
    prismaMock.$queryRaw.mockResolvedValue([rawRow({ id: 3, eventCalledAt: new Date(T0.getTime() + 40 * 60_000), customerName: null })]);
    const body = await (await call("GET", "/sla?from=2026-10-19&to=2026-10-19")).json();
    expect(body.worst.items[0].customerName).toBeNull();
    prismaMock.$queryRaw.mockResolvedValue([rawRow({ id: 3, eventCalledAt: new Date(T0.getTime() + 40 * 60_000) })]);
    const csv = await (await call("GET", "/export?report=sla&from=2026-10-19&to=2026-10-19")).text();
    expect(csv).not.toContain("Maria Secreta");
  });

  it("/export csv: cabeçalhos, BOM, anti-injection, sem PII e igual à tela", async () => {
    prismaMock.$queryRaw.mockResolvedValue([rawRow({ id: 1 }), rawRow({ id: 3, ticketNumber: "A3", eventCalledAt: new Date(T0.getTime() + 40 * 60_000) })]);
    const res = await call("GET", "/export?report=sla&from=2026-10-19&to=2026-10-19");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="analytics-sla-2026-10-19_2026-10-19.csv"');
    const bytes = new Uint8Array(await res.clone().arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]); // BOM UTF-8
    const text = await res.text();
    for (const h of ["# periodo:", "# filtros:", "# fuso:", "# fonte:", "# gerado em:"]) expect(text).toContain(h);
    expect(text).toContain("'=A001"); // ticketNumber malicioso neutralizado
    expect(text).not.toContain("Maria Secreta");
    expect(text).not.toMatch(/customerName|operatorId|rating|notes/i);
    const violations = text.split("# bloco: maiores violacoes\r\n")[1].split("\r\n").filter((l) => l && !l.includes("senha;servico"));
    expect(violations).toHaveLength(2); // = worst.total da tela
    expect(violations[0]).toContain(";40;10;30");
  });

  it("/export sla: totais do CSV == summary/byService do /sla, sem PII", async () => {
    prismaMock.$queryRaw.mockResolvedValue([
      rawRow({ id: 1 }), rawRow({ id: 2, eventCalledAt: new Date(T0.getTime() + 2 * 60_000) }),
      rawRow({ id: 3, eventCalledAt: new Date(T0.getTime() + 40 * 60_000) }),
      rawRow({ id: 4, status: "waiting", eventCalledAt: null, calledAt: null }),
    ]);
    const q = "from=2026-10-19&to=2026-10-19";
    const sla = await (await call("GET", `/sla?${q}`)).json();
    const text = await (await call("GET", `/export?report=sla&${q}`)).text();
    const s = sla.summary;
    expect(text).toContain("# bloco: resumo");
    expect(text).toContain("avaliadas;dentro;fora;sem_meta;nao_chamadas;dentro_pct");
    expect(text).toContain(`${s.evaluated};${s.within};${s.breached};${s.withoutTarget};${s.notCalled};${String(s.withinPct).replace(".", ",")}`);
    expect(s.notCalled).toBe(1);
    expect(text).toContain("# bloco: por servico");
    const g = sla.byService[0];
    expect(text).toContain(`Consulta;${g.evaluated};${g.within};${g.breached};${String(g.withinPct).replace(".", ",")}`);
    expect(g.withinPct).toBe(33.3);
    expect(text).not.toMatch(/Maria Secreta|customerName|operatorId|notes/i);
  });

  it("/sla e /export sla com 0 avaliadas: withinPct null (sem NaN/Infinity/0 enganoso) em summary, grupos e evolução", async () => {
    // Só tickets não chamados: nenhum entra no denominador do SLA.
    prismaMock.$queryRaw.mockResolvedValue([
      rawRow({ id: 1, status: "waiting", eventCalledAt: null, calledAt: null, startedAt: null, finishedAt: null }),
      rawRow({ id: 2, status: "cancelled", eventCalledAt: null, calledAt: null, startedAt: null, finishedAt: null }),
    ]);
    const q = "from=2026-10-19&to=2026-10-20";
    const res = await call("GET", `/sla?${q}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.summary).toMatchObject({ evaluated: 0, within: 0, breached: 0, notCalled: 2, withinPct: null });
    expect(body.byService).toEqual([]);
    expect(body.byUnit).toEqual([]);
    expect(body.evolution).toEqual([
      { bucket: "2026-10-19", evaluated: 0, withinPct: null },
      { bucket: "2026-10-20", evaluated: 0, withinPct: null },
    ]);
    expect(body.worst.total).toBe(0);

    const text = await (await call("GET", `/export?report=sla&${q}`)).text();
    expect(text).not.toMatch(/NaN|Infinity/);
    // dentro_pct vazio (null) na linha do resumo, não "0".
    expect(text).toContain("avaliadas;dentro;fora;sem_meta;nao_chamadas;dentro_pct\r\n0;0;0;0;2;\r\n");
  });

  it("/sla: ticket com called_at e sem evento 'called' entra no SLA (source mixed)", async () => {
    prismaMock.$queryRaw.mockResolvedValue([
      rawRow({ id: 1, eventCalledAt: null, calledAt: new Date(T0.getTime() + 30 * 60_000) }),
    ]);
    const body = await (await call("GET", "/sla?from=2026-10-19&to=2026-10-19")).json();
    expect(body.summary).toMatchObject({ evaluated: 1, notCalled: 0, breached: 1 });
    expect(body.meta.source).toBe("mixed");
  });

  it("/export performance e demand", async () => {
    prismaMock.$queryRaw.mockResolvedValue([rawRow()]);
    const perf = await (await call("GET", "/export?report=performance&from=2026-10-19&to=2026-10-19")).text();
    expect(perf).toContain("periodo;emitidas;concluidas");
    expect(perf).toContain("2026-10-19;1;1");

    prismaMock.$queryRaw.mockResolvedValue([{ dow: 1, hour: 9, count: 2 }]);
    const dem = await call("GET", "/export?report=demand&from=2026-10-19&to=2026-10-25&metric=called");
    expect(dem.headers.get("content-disposition")).toContain("analytics-demand-2026-10-19_2026-10-25.csv");
    const demText = await dem.text();
    expect(demText).toContain("dia_semana;hora;chamadas");
    expect(demText).toContain("segunda;9;2");
  });

  it("/export sla: teto de 10000 linhas com aviso", async () => {
    const many = Array.from({ length: 10_050 }, (_, i) => rawRow({ id: i + 1, ticketNumber: `A${i}`, eventCalledAt: new Date(T0.getTime() + 60 * 60_000) }));
    prismaMock.$queryRaw.mockResolvedValue(many);
    const text = await (await call("GET", "/export?report=sla&from=2026-10-19&to=2026-10-19")).text();
    expect(text).toContain("# aviso: exportacao limitada a 10000 de 10050");
    const violations = text.split("# bloco: maiores violacoes\r\n")[1].split("\r\n").filter((l) => l);
    expect(violations).toHaveLength(10_001); // cabeçalho + 10000
  });
});

describe("/api/analytics/sla/steps e /sla/operators", () => {
  beforeEach(() => stubBarramento(adminLinks));
  const ev = (id: number, ticketId: number, eventType: string, min: number, over: Record<string, unknown> = {}) => ({
    id, ticketId, workflowId: null, ticketCreatedAt: T0, eventType, occurredAt: new Date(T0.getTime() + min * 60_000),
    operatorId: null, step: 1, ...over,
  });
  const q = "from=2026-10-19&to=2026-10-19";

  it("/sla/steps: contrato, no-store, nomes de fluxo/etapa com fallback e filtro de operador ignorado", async () => {
    prismaMock.$queryRaw.mockImplementation(async (sql: any) => {
      if (String(sql?.sql).includes("FROM workflows")) return [{ workflowId: 4, workflowName: "Fluxo X", stepOrder: 1, stepName: "Triagem" }];
      return [
        ev(1, 1, "created", 0, { workflowId: 4 }), ev(2, 1, "called", 5, { workflowId: 4, operatorId: 3 }),
        ev(3, 1, "forwarded", 15, { workflowId: 4, step: 1 }), ev(4, 1, "called", 45, { workflowId: 4, step: 2 }),
        ev(5, 2, "created", 0), ev(6, 2, "called", 2),
        ev(7, 3, "created", 0), // em espera => incompleto
      ];
    });
    const res = await call("GET", `/sla/steps?${q}&operatorId=9`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body.meta).toMatchObject({ cohort: "emissao", source: "events" });
    expect(body.steps).toEqual([
      expect.objectContaining({ workflowId: null, workflowName: "Etapa única", stepName: "Etapa única", stepOrder: 1, samples: 1, avg: 2, lowSample: true, p90: null, slowest: false }),
      expect.objectContaining({ workflowId: 4, workflowName: "Fluxo X", stepName: "Triagem", stepOrder: 1, avg: 5, slowest: false }),
      expect.objectContaining({ workflowId: 4, workflowName: "Fluxo X", stepName: "Etapa 2", stepOrder: 2, avg: 30, slowest: true }),
    ]);
    expect(body.incompleteTickets).toBe(1);
    expect(body.discarded).toEqual({ negative: 0, outlier: 0 });
    const sqls = prismaMock.$queryRaw.mock.calls.map((c: any) => c[0]).filter((x: any) => String(x?.sql).includes("FROM tickets t"));
    expect(sqls.some((x: any) => x.values?.includes(9))).toBe(false); // operatorId não filtra
  });

  it("/sla/operators: ranking por atendimento médio, nome do diretório com fallback, filtro de operador ignorado", async () => {
    prismaMock.$queryRaw.mockImplementation(async (sql: any) => {
      if (String(sql?.sql).includes("operator_directory")) return [{ operatorId: 8, name: "Ana Souza" }];
      const t = (id: number, op: number, start: number, end: number) => [
        ev(id * 10, id, "created", 0), ev(id * 10 + 1, id, "called", start - 1, { operatorId: op }),
        ev(id * 10 + 2, id, "started", start, { operatorId: op }), ev(id * 10 + 3, id, "finished", end, { operatorId: op }),
      ];
      return [...t(1, 7, 2, 12), ...t(2, 8, 2, 42)];
    });
    const res = await call("GET", `/sla/operators?${q}&operatorId=7`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body.operators.map((o: any) => [o.operatorId, o.name, o.service.avg, o.response.avg])).toEqual([
      [8, "Ana Souza", 40, 1], [7, "Operador #7", 10, 1],
    ]);
    expect(body.operators[0].service).toMatchObject({ count: 1, lowSample: true, p90: null });
    const sqls = prismaMock.$queryRaw.mock.calls.map((c: any) => c[0]).filter((x: any) => String(x?.sql).includes("FROM tickets t"));
    expect(sqls.some((x: any) => x.values?.includes(7))).toBe(false);
  });

  it("sem a tabela ticket_events (42P01): resposta vazia, source=tickets, sem 500", async () => {
    prismaMock.$queryRaw.mockRejectedValue(Object.assign(new Error("x"), { code: "P2010", meta: { code: "42P01" } }));
    for (const path of ["/sla/steps", "/sla/operators"]) {
      const res = await call("GET", `${path}?${q}`);
      expect(res.status, path).toBe(200);
      const body = await res.json();
      expect(body.meta.source).toBe("tickets");
      expect(body.meta.eventsSince).toBeNull();
      expect(body[path.endsWith("steps") ? "steps" : "operators"]).toEqual([]);
      expect(body.incompleteTickets).toBe(0);
    }
  });

  it("filtro inválido => 400; erro inesperado do banco => 500", async () => {
    expect((await call("GET", "/sla/steps?priority=foo")).status).toBe(400);
    expect((await call("GET", "/sla/operators?unitId=abc")).status).toBe(400);
    prismaMock.$queryRaw.mockRejectedValue(new Error("canceling statement due to statement timeout"));
    expect((await call("GET", `/sla/steps?${q}`)).status).toBeGreaterThanOrEqual(500);
  });
});

describe("/api/analytics/targets", () => {
  beforeEach(() => stubBarramento(adminLinks));

  it("GET devolve fuso, padrão, serviços e overrides (valores corrompidos caem nos padrões)", async () => {
    prismaMock.systemSetting.findMany.mockResolvedValue([
      { key: "analytics.defaultWaitMinutes", value: 30 },
      { key: "analytics.slaOverrides", value: [{ serviceId: 1, waitMinutes: 12 }] },
      { key: "analytics.timezone", value: "Mars/Olympus" },
      { key: "outra.chave", value: 1 },
    ]);
    const body = await (await call("GET", "/targets")).json();
    expect(body).toEqual({
      timezone: "America/Sao_Paulo",
      defaultWaitMinutes: 30,
      services: [{ serviceId: 1, name: "Consulta", slaMinutes: 10 }],
      overrides: [{ serviceId: 1, waitMinutes: 12 }],
    });
  });

  it("PUT válido grava com updated_by e valida serviço/unidade no banco", async () => {
    const res = await call("PUT", "/targets", {
      body: { defaultWaitMinutes: 25, timezone: "America/Manaus", overrides: [{ serviceId: 1, unitId: 1, priority: "priority", waitMinutes: 5 }] },
    });
    expect(res.status).toBe(200);
    const keys = prismaMock.systemSetting.upsert.mock.calls.map((c: any) => c[0].where.empresaOperadoraId_key.key).sort();
    expect(keys).toEqual(["analytics.defaultWaitMinutes", "analytics.slaOverrides", "analytics.timezone"]);
    expect(prismaMock.systemSetting.upsert.mock.calls[0][0].create.updatedBy).toBe(7);
  });

  it("PUT defaultWaitMinutes:null limpa o padrão (JSON null)", async () => {
    await call("PUT", "/targets", { body: { defaultWaitMinutes: null } });
    expect(prismaMock.systemSetting.upsert).toHaveBeenCalledTimes(1);
    expect(prismaMock.systemSetting.upsert.mock.calls[0][0].where.empresaOperadoraId_key.key).toBe("analytics.defaultWaitMinutes");
  });

  it.each([
    [{ defaultWaitMinutes: 0 }, "defaultWaitMinutes"],
    [{ defaultWaitMinutes: 1441 }, "defaultWaitMinutes"],
    [{ timezone: "Europe/Paris" }, "timezone"],
    [{ overrides: [{ serviceId: 99, waitMinutes: 5 }] }, "overrides.0.serviceId"],
    [{ overrides: [{ unitId: 99, waitMinutes: 5 }] }, "overrides.0.unitId"],
    [{ overrides: [{ waitMinutes: 5 }, { waitMinutes: 6 }] }, "overrides.1"],
    [{ overrides: Array.from({ length: 201 }, () => ({ waitMinutes: 5 })) }, "overrides"],
    [{ hack: true }, ""],
  ])("PUT inválido %j => 400 e nada é gravado", async (body, path) => {
    prismaMock.service.findMany.mockResolvedValue([]);
    prismaMock.unit.findMany.mockResolvedValue([]);
    const res = await call("PUT", "/targets", { body });
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toBe("validation");
    expect(json.issues.some((i: any) => i.path === path)).toBe(true);
    expect(prismaMock.systemSetting.upsert).not.toHaveBeenCalled();
  });
});
