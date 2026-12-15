import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { createPrismaMock } from "../../../../test/prismaMock.ts";
import { NOW, PEPPER } from "../../../../test/captacaoFixtures.ts";

// GET /api/admin/captacao/agendamentos ("Agendados do dia"). Auth/RBAC simulados aqui; guard real em
// captacaoAdmin.rbac.test.ts.
let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));
vi.mock("../../../../platform/auth/authMiddleware.ts", async () => ({
  default: (await import("../../../../test/fakeAuth.ts")).fakeUserAuth(42, () => (guard.level === "gestao" ? undefined : ["captacao.atendimento"])),
}));
// O nível (gestao|atendimento) que o guard real gravaria no contexto; muda por teste.
const guard = vi.hoisted(() => ({ level: "gestao" as "gestao" | "atendimento" }));

const captacaoAdmin = (await import("./captacaoAdmin.ts")).default;
const { errorHandler } = await import("../../../../platform/http/errorHandler.ts");
const { createCaptacaoHasher } = await import("../../infra/captacaoToken.ts");

const BASE = "/api/admin/captacao";

const app = () => {
  const a = new Hono();
  a.route(BASE, captacaoAdmin);
  a.onError(errorHandler);
  return a;
};
const call = (path: string) => app().request(`${BASE}${path}`, { method: "GET" });
const search = (body: unknown) =>
  app().request(`${BASE}/agendamentos/dia/busca`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const row = (overrides: Record<string, unknown> = {}) => ({
  id: 5,
  agendaId: 1,
  slotStart: new Date("2026-11-03T12:00:00Z"),
  slotDate: new Date("2026-11-03T00:00:00Z"),
  status: "AGENDADO",
  donorName: "Maria Silva",
  donorEmail: "maria@example.com",
  donorPhone: null,
  donorCpf: "12345678909",
  createdAt: NOW,
  confirmExpiresAt: null,
  confirmedAt: null,
  cancelledAt: null,
  anonymizedAt: null,
  agenda: { name: "Doação de sangue", unitId: 1, serviceId: 2, timezone: "America/Sao_Paulo" },
  ...overrides,
});

const findManyArgs = (i = 0) => prismaMock.captacaoAgendamento.findMany.mock.calls[i][0];
const auditRows = () => prismaMock.captacaoAuditLog.createMany.mock.calls.flatMap((c: any) => c[0].data);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  guard.level = "gestao";
  prismaMock = createPrismaMock();
  process.env.CAPTACAO_PEPPER = PEPPER;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  prismaMock.captacaoAgendamento.findMany.mockResolvedValue([row()]);
  prismaMock.captacaoAgendamento.count.mockResolvedValue(1);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("GET /agendamentos (agendados do dia)", () => {
  it("item traz os alertas de triagem (regras com ação ALERT); sem alerta devolve lista vazia", async () => {
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([
      row({ id: 5, triageAlerts: ["Peso abaixo de 60 kg: avaliar", 42] }),
      row({ id: 6, triageAlerts: null }),
    ]);
    prismaMock.captacaoAgendamento.count.mockResolvedValue(2);
    const body = await (await call("/agendamentos?date=2026-11-03")).json();
    expect(body.items[0].triageAlerts).toEqual(["Peso abaixo de 60 kg: avaliar"]);
    expect(body.items[1].triageAlerts).toEqual([]);
    expect(findManyArgs().select.triageAlerts).toBe(true);
  });

  it("200: envelope paginado, item com agendaName/unitId/serviceId, CPF mascarado, ordenado por horário", async () => {
    const res = await call("/agendamentos?date=2026-11-03");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ total: 1, page: 1, limit: 20 });
    expect(body.items[0]).toMatchObject({
      id: 5,
      agendaId: 1,
      agendaName: "Doação de sangue",
      unitId: 1,
      serviceId: 2,
      slotDate: "2026-11-03",
      status: "AGENDADO",
      donorName: "Maria Silva",
      donorCpf: "***.456.789-**",
      anonymized: false,
    });
    expect(body.items[0]).toMatchObject({ agendaTimezone: "America/Sao_Paulo" });
    // Minimização: a lista do dia nunca devolve contato (nem pede ao banco)
    expect(body.items[0]).not.toHaveProperty("donorEmail");
    expect(body.items[0]).not.toHaveProperty("donorPhone");
    expect(findManyArgs().select.donorEmail).toBeUndefined();
    expect(findManyArgs().select.donorPhone).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("maria@example.com");
    expect(body.items[0]).not.toHaveProperty("respostas");
    expect(body.items[0]).not.toHaveProperty("agenda");
    const args = findManyArgs();
    expect(args.where).toEqual({ slotDate: new Date("2026-11-03T00:00:00Z") });
    expect(args.orderBy).toEqual([{ slotStart: "asc" }, { id: "asc" }]);
    expect(args.select.respostas).toBeUndefined();
    expect(args).toMatchObject({ skip: 0, take: 20 });
  });

  it("sem date: hoje em America/Sao_Paulo (23h local ainda é o mesmo dia, mesmo já sendo o dia seguinte em UTC)", async () => {
    vi.setSystemTime(new Date("2026-11-03T01:30:00Z")); // 02/11 22:30 em São Paulo
    await call("/agendamentos");
    expect(findManyArgs().where.slotDate).toEqual(new Date("2026-11-02T00:00:00Z"));

    vi.setSystemTime(new Date("2026-11-03T03:00:00Z")); // 03/11 00:00 em São Paulo
    await call("/agendamentos");
    expect(findManyArgs(1).where.slotDate).toEqual(new Date("2026-11-03T00:00:00Z"));
  });

  it("filtros unitId/serviceId (pela agenda), status e paginação", async () => {
    const res = await call("/agendamentos?date=2026-11-03&unitId=1&serviceId=2&status=AGENDADO&page=3&limit=10");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ page: 3, limit: 10 });
    const args = findManyArgs();
    expect(args.where).toEqual({
      slotDate: new Date("2026-11-03T00:00:00Z"),
      status: "AGENDADO",
      agenda: { unitId: 1, serviceId: 2 },
    });
    expect(args).toMatchObject({ skip: 20, take: 10 });
    expect(prismaMock.captacaoAgendamento.count.mock.calls[0][0].where).toEqual(args.where);
  });

  it("GET rejeita `q` (e qualquer parâmetro desconhecido) com 400: termo não trafega na URL", async () => {
    expect((await call("/agendamentos?q=12345678909")).status).toBe(400);
    expect((await call("/agendamentos?foo=1")).status).toBe(400);
    expect(prismaMock.captacaoAgendamento.findMany).not.toHaveBeenCalled();
  });

  it("GET: page acima de 1000 => 400", async () => {
    expect((await call("/agendamentos?page=1001")).status).toBe(400);
    expect((await call("/agendamentos?page=1000")).status).toBe(200);
  });

  it("GET audita LIST_APPOINTMENTS só com ids de agenda", async () => {
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([row(), row({ id: 6 }), row({ id: 7, agendaId: 4 })]);
    await call("/agendamentos?date=2026-11-03");
    expect(auditRows()).toEqual([
      { empresaOperadoraId: 1, userId: 42, action: "LIST_APPOINTMENTS", agendaId: 1, agendamentoId: null, at: NOW },
      { empresaOperadoraId: 1, userId: 42, action: "LIST_APPOINTMENTS", agendaId: 4, agendamentoId: null, at: NOW },
    ]);
  });

  it("sem resultado: lista vazia e a consulta ainda é auditada", async () => {
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([]);
    prismaMock.captacaoAgendamento.count.mockResolvedValue(0);
    const res = await call("/agendamentos?date=2026-11-03");
    expect(await res.json()).toEqual({ items: [], total: 0, page: 1, limit: 20 });
    expect(auditRows()).toEqual([{ empresaOperadoraId: 1, userId: 42, action: "LIST_APPOINTMENTS", agendaId: null, agendamentoId: null, at: NOW }]);
  });

  it("pendente vencido aparece como EXPIRADO e anonimizado como tal (mesmo contrato da lista por agenda)", async () => {
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([
      row({ status: "PENDENTE_CONFIRMACAO", confirmExpiresAt: new Date("2026-11-01T00:00:00Z") }),
      row({ id: 6, donorCpf: null, anonymizedAt: NOW }),
    ]);
    const body = await (await call("/agendamentos?date=2026-11-03")).json();
    expect(body.items[0].status).toBe("EXPIRADO");
    expect(body.items[1]).toMatchObject({ donorCpf: null, anonymized: true });
  });

  it("400: data inválida, status inválido, ids/limites inválidos", async () => {
    for (const qs of [
      "date=2026-13-01",
      "date=03/11/2026",
      "status=XPTO",
      "unitId=abc",
      "unitId=0",
      "serviceId=-1",
      "limit=101",
      "limit=0",
      "page=0",
    ]) {
      expect((await call(`/agendamentos?${qs}`)).status, qs).toBe(400);
    }
    expect(prismaMock.captacaoAgendamento.findMany).not.toHaveBeenCalled();
  });

  it("não colide com /agendamentos/:id", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(null);
    expect((await call("/agendamentos/9")).status).toBe(404);
    expect(prismaMock.captacaoAgendamento.findMany).not.toHaveBeenCalled();
  });
});

describe("POST /agendamentos/dia/busca (termo no corpo)", () => {
  const hasher = createCaptacaoHasher(PEPPER);
  const day = "2026-11-03";

  it("200 por nome: contains case-insensitive, sem anonimizados, filtros e paginação do corpo", async () => {
    const res = await search({ date: day, q: "  mar  ", unitId: 1, serviceId: 2, status: "AGENDADO", page: 2, limit: 10 });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ total: 1, page: 2, limit: 10 });
    expect(body.items[0]).toMatchObject({ agendaName: "Doação de sangue", unitId: 1, serviceId: 2, donorCpf: "***.456.789-**" });
    const args = findManyArgs();
    expect(args.where).toEqual({
      slotDate: new Date("2026-11-03T00:00:00Z"),
      status: "AGENDADO",
      agenda: { unitId: 1, serviceId: 2 },
      anonymizedAt: null,
      OR: [{ donorName: { contains: "mar", mode: "insensitive" } }],
    });
    expect(args).toMatchObject({ skip: 10, take: 10 });
    expect(args.orderBy).toEqual([{ slotStart: "asc" }, { id: "asc" }]);
    // Busca por nome também é busca por titular: PERSON_SEARCH, sem o termo
    expect(auditRows()).toEqual([{ empresaOperadoraId: 1, userId: 42, action: "PERSON_SEARCH", agendaId: 1, agendamentoId: null, at: NOW }]);
    expect(JSON.stringify(auditRows()).toLowerCase()).not.toContain("mar ");
  });

  it("sem date usa hoje em America/Sao_Paulo", async () => {
    vi.setSystemTime(new Date("2026-11-03T01:30:00Z"));
    await search({ q: "maria" });
    expect(findManyArgs().where.slotDate).toEqual(new Date("2026-11-02T00:00:00Z"));
  });

  it("escapa percent, underscore e barra invertida no contains (curingas viram literais)", async () => {
    await search({ date: day, q: String.raw`50%_a\b` });
    expect(findManyArgs().where.OR).toEqual([{ donorName: { contains: String.raw`50\%\_a\\b`, mode: "insensitive" } }]);
  });

  it("nome com menos de 3 caracteres => 400 com fields.q", async () => {
    const res = await search({ date: day, q: "ma" });
    expect(res.status).toBe(400);
    expect((await res.json()).fields).toHaveProperty("q");
    expect(prismaMock.captacaoAgendamento.findMany).not.toHaveBeenCalled();
  });

  it("CPF (com ou sem máscara): personKey HMAC ou CPF gravado; audita PERSON_SEARCH sem o termo", async () => {
    const expected = [{ personKey: hasher.personKey({ cpf: "12345678909", email: "" }) }, { donorCpf: "12345678909" }];
    await search({ date: day, q: "123.456.789-09" });
    expect(findManyArgs().where).toMatchObject({ anonymizedAt: null, OR: expected });
    await search({ date: day, q: "12345678909" });
    expect(findManyArgs(1).where.OR).toEqual(expected);
    expect(auditRows()).toEqual([
      { empresaOperadoraId: 1, userId: 42, action: "PERSON_SEARCH", agendaId: 1, agendamentoId: null, at: NOW },
      { empresaOperadoraId: 1, userId: 42, action: "PERSON_SEARCH", agendaId: 1, agendamentoId: null, at: NOW },
    ]);
    expect(JSON.stringify(auditRows())).not.toContain("12345678909");
  });

  it("e-mail: personKey canônica ou e-mail gravado; sem resultado ainda audita PERSON_SEARCH", async () => {
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([]);
    prismaMock.captacaoAgendamento.count.mockResolvedValue(0);
    await search({ date: day, q: "Maria@Example.com" });
    expect(findManyArgs().where.OR).toEqual([
      { personKey: hasher.personKey({ email: "maria@example.com" }) },
      { donorEmail: "maria@example.com" },
    ]);
    expect(auditRows()).toEqual([{ empresaOperadoraId: 1, userId: 42, action: "PERSON_SEARCH", agendaId: null, agendamentoId: null, at: NOW }]);
  });

  it("CPF/e-mail sem CAPTACAO_PEPPER => 503; nome continua funcionando", async () => {
    delete process.env.CAPTACAO_PEPPER;
    expect((await search({ q: "12345678909" })).status).toBe(503);
    expect((await search({ q: "Maria" })).status).toBe(200);
  });

  it("400: sem q, q vazio/longo, page>1000, limit>100, tipos errados, campo desconhecido, data inválida", async () => {
    for (const body of [
      {},
      { q: "   " },
      { q: "a".repeat(101) },
      { q: "maria", page: 1001 },
      { q: "maria", page: 0 },
      { q: "maria", limit: 101 },
      { q: "maria", unitId: "1" },
      { q: "maria", unitId: 0 },
      { q: "maria", status: "XPTO" },
      { q: "maria", date: "2026-13-01" },
      { q: "maria", extra: 1 },
    ]) {
      expect((await search(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(prismaMock.captacaoAgendamento.findMany).not.toHaveBeenCalled();
  });

  it("400: corpo array, string, número, null, vazio ou JSON inválido (nunca 500, nunca consulta o banco)", async () => {
    for (const raw of ["[]", '["maria"]', '"maria"', "123", "null", "", "{invalido"]) {
      const res = await app().request(`${BASE}/agendamentos/dia/busca`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: raw,
      });
      expect(res.status, raw).toBe(400);
    }
    expect(prismaMock.captacaoAgendamento.findMany).not.toHaveBeenCalled();
  });

  it("q de 2 caracteres => 400; campo extra => 400; page 1001 => 400 (1000 passa)", async () => {
    expect((await search({ q: "ab" })).status).toBe(400);
    expect((await search({ q: "maria", campoExtra: "x" })).status).toBe(400);
    expect((await search({ q: "maria", page: 1001 })).status).toBe(400);
    expect((await search({ q: "maria", page: 1000 })).status).toBe(200);
  });

  it("LGPD: resposta só com CPF mascarado; logs e auditoria nunca contêm o CPF completo nem o termo buscado", async () => {
    const spies = [
      console.info,
      console.error,
      vi.spyOn(console, "warn").mockImplementation(() => {}),
      vi.spyOn(console, "log").mockImplementation(() => {}),
    ];
    for (const q of ["123.456.789-09", "12345678909", "Maria@Example.com", "Maria Silva"]) {
      const res = await search({ date: day, q });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain("12345678909");
      expect(text).not.toContain("123.456.789-09");
      expect(text).toContain("***.456.789-**");
    }
    const logs = JSON.stringify(spies.flatMap((s: any) => s.mock.calls));
    const audit = JSON.stringify(auditRows());
    for (const blob of [logs, audit]) {
      expect(blob).not.toContain("12345678909");
      expect(blob).not.toContain("123.456.789-09");
      expect(blob.toLowerCase()).not.toContain("maria@example.com");
      expect(blob.toLowerCase()).not.toContain("maria silva");
    }
  });

  it("400 de validação não ecoa o termo buscado", async () => {
    const res = await search({ q: "zz-termo-secreto", page: 5000 });
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain("zz-termo-secreto");
  });

  it("não é capturado por /agendamentos/:id nem /agendamentos/busca", async () => {
    await search({ q: "maria" });
    expect(prismaMock.captacaoAgendamento.findMany).toHaveBeenCalledTimes(1);
  });
});

describe("nível atendimento: só o dia de hoje (America/Sao_Paulo)", () => {
  beforeEach(() => {
    guard.level = "atendimento";
  });

  it("GET: sem date ou date de hoje passa; outro dia => 403 ATTENDANCE_DAY_ONLY sem consultar o banco", async () => {
    expect((await call("/agendamentos")).status).toBe(200);
    expect((await call("/agendamentos?date=2026-11-02")).status).toBe(200);
    prismaMock.captacaoAgendamento.findMany.mockClear();
    for (const d of ["2026-11-01", "2026-11-03"]) {
      const res = await call(`/agendamentos?date=${d}`);
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("ATTENDANCE_DAY_ONLY");
    }
    expect(prismaMock.captacaoAgendamento.findMany).not.toHaveBeenCalled();
    expect(auditRows().length).toBe(2);
  });

  it("POST: date de outro dia => 403; hoje passa; busca por e-mail casa no servidor mas não devolve o e-mail", async () => {
    const res = await search({ date: "2026-11-03", q: "maria" });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("ATTENDANCE_DAY_ONLY");
    expect(prismaMock.captacaoAgendamento.findMany).not.toHaveBeenCalled();

    const ok = await search({ q: "maria@example.com" });
    expect(ok.status).toBe(200);
    expect(findManyArgs().where.OR).toEqual(expect.arrayContaining([{ donorEmail: "maria@example.com" }]));
    expect(await ok.text()).not.toContain("maria@example.com");
  });

  it("o hoje respeita o fuso de São Paulo", async () => {
    vi.setSystemTime(new Date("2026-11-03T01:30:00Z")); // 02/11 22:30 em São Paulo
    expect((await call("/agendamentos?date=2026-11-02")).status).toBe(200);
    expect((await call("/agendamentos?date=2026-11-03")).status).toBe(403);
  });

  it("gestão continua livre para qualquer data", async () => {
    guard.level = "gestao";
    expect((await call("/agendamentos?date=2026-10-01")).status).toBe(200);
    expect((await search({ date: "2026-10-01", q: "maria" })).status).toBe(200);
  });
});

describe("PATCH /agendamentos/:id/status: check-in por nível", () => {
  const patch = (status: string) =>
    app().request(`${BASE}/agendamentos/5/status`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status }),
    });
  const stored = (overrides: Record<string, unknown> = {}) => ({
    id: 5,
    agendaId: 1,
    slotDate: new Date("2026-11-02T00:00:00Z"), // hoje (NOW = 02/11 09:00 em São Paulo)
    status: "AGENDADO",
    agenda: { slug: "doacao", name: "Doação", timezone: "America/Sao_Paulo", instructions: null, unitId: 1, serviceId: 2 },
    ...overrides,
  });

  beforeEach(() => {
    guard.level = "atendimento";
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(stored());
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValue({ count: 1 });
    // COMPARECEU emite a senha (cobertura detalhada em captacaoAdmin.checkin.test.ts)
    prismaMock.service.findUnique.mockResolvedValue({ id: 2, prefix: "D", name: "Doação", isActive: true });
    prismaMock.ticket.count.mockResolvedValue(0);
    prismaMock.ticket.create.mockImplementation(async ({ data }: any) => ({ id: 77, ...data }));
  });

  it("atendimento: hoje, só a partir de AGENDADO; update + auditoria (com agendaId) na MESMA transação", async () => {
    const res = await patch("COMPARECEU");
    expect(res.status).toBe(200);
    expect(prismaMock.captacaoAgendamento.updateMany).toHaveBeenCalledWith({
      where: { id: 5, status: { in: ["AGENDADO"] } },
      data: { status: "COMPARECEU" },
    });
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(auditRows()).toEqual([
      { empresaOperadoraId: 1, userId: 42, action: "SET_ATTENDANCE", agendaId: 1, agendamentoId: 5, details: { ticketId: 77 }, at: NOW },
    ]);
  });

  it("falha da auditoria desfaz a presença (propaga o erro dentro da transação)", async () => {
    prismaMock.captacaoAuditLog.createMany.mockRejectedValueOnce(new Error("db"));
    expect((await patch("FALTOU")).status).toBe(500);
  });

  it("atendimento: dia do agendamento != hoje (fuso da agenda) => 409 OUTSIDE_ATTENDANCE_DAY, sem gravar", async () => {
    for (const slotDate of ["2026-11-01", "2026-11-03"]) {
      prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(stored({ slotDate: new Date(`${slotDate}T00:00:00Z`) }));
      const res = await patch("COMPARECEU");
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("OUTSIDE_ATTENDANCE_DAY");
    }
    expect(prismaMock.captacaoAgendamento.updateMany).not.toHaveBeenCalled();
    expect(auditRows()).toEqual([]);
  });

  it("atendimento usa o fuso da AGENDA (não o de São Paulo) para decidir 'hoje'", async () => {
    vi.setSystemTime(new Date("2026-11-02T16:00:00Z")); // 02/11 em São Paulo, já 03/11 01:00 em Tóquio
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(
      stored({ slotDate: new Date("2026-11-03T00:00:00Z"), agenda: { timezone: "Asia/Tokyo" } }),
    );
    expect((await patch("COMPARECEU")).status).toBe(200);
  });

  it("atendimento não reverte COMPARECEU/FALTOU: 409 INVALID_TRANSITION (a troca só casa com AGENDADO)", async () => {
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(stored({ status: "COMPARECEU" }));
    const res = await patch("FALTOU");
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("INVALID_TRANSITION");
    expect(auditRows()).toEqual([]);
  });

  it("gestão corrige qualquer data e reverte presença (AGENDADO/COMPARECEU/FALTOU)", async () => {
    guard.level = "gestao";
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(stored({ slotDate: new Date("2026-10-01T00:00:00Z"), status: "FALTOU" }));
    expect((await patch("COMPARECEU")).status).toBe(200);
    expect(prismaMock.captacaoAgendamento.updateMany).toHaveBeenCalledWith({
      where: { id: 5, status: { in: ["AGENDADO", "COMPARECEU", "FALTOU"] } },
      data: { status: "COMPARECEU" },
    });
  });

  it("agendamento inexistente => 404", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(null);
    expect((await patch("COMPARECEU")).status).toBe(404);
  });

  it("atendimento: anonimizado/pendente/expirado/cancelado => 409 INVALID_TRANSITION, sem auditoria", async () => {
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValue({ count: 0 });
    for (const status of ["ANONIMIZADO", "PENDENTE_CONFIRMACAO", "EXPIRADO", "CANCELADO"]) {
      prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(stored({ status }));
      const res = await patch("COMPARECEU");
      expect(res.status, status).toBe(409);
      expect((await res.json()).code, status).toBe("INVALID_TRANSITION");
    }
    expect(auditRows()).toEqual([]);
  });

  it("rollback: auditoria falha => 500 e a transação (update + audit) é a mesma que propaga o erro", async () => {
    let committed = false;
    prismaMock.$transaction.mockImplementationOnce(async (cb: any) => {
      const r = await cb(prismaMock);
      committed = true;
      return r;
    });
    prismaMock.captacaoAuditLog.createMany.mockRejectedValueOnce(new Error("db"));
    expect((await patch("COMPARECEU")).status).toBe(500);
    expect(committed).toBe(false);
    expect(prismaMock.captacaoAgendamento.updateMany).toHaveBeenCalledTimes(1);
  });

  it("captacaoLevel ausente é tratado como atendimento (mais restrito)", async () => {
    guard.level = undefined as any;
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(stored({ slotDate: new Date("2026-10-01T00:00:00Z") }));
    const res = await patch("COMPARECEU");
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("OUTSIDE_ATTENDANCE_DAY");
    expect((await call("/agendamentos?date=2026-10-01")).status).toBe(403);
  });
});

