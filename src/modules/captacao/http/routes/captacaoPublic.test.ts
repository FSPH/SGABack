import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { createPrismaMock, setGlobalConsent } from "../../../../test/prismaMock.ts";
import { invalidateGlobalConsentCache } from "../../application/captacaoConsentCache.ts";
import {
  GUARDIAN_CONSENT_TEXT,
  HEALTH_CONSENT_TEXT,
  NOW,
  PEPPER,
  PRIVACY_NOTICE,
  SLOT,
  agendaRow,
  appointmentBody,
  questionarioRow,
} from "../../../../test/captacaoFixtures.ts";

let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", async () => ({
  db: () => prismaMock,
  dbUnscoped: (await import("../../../../test/publicTenantFake.ts")).dbUnscopedFake,
}));
// A tentativa imediata de envio é do worker (testado em services/emailWorker.test.ts); aqui só o disparo.
const notifyEmailQueued = vi.fn();
vi.mock("../../infra/emailWorker.ts", () => ({ notifyEmailQueued: (id: unknown) => notifyEmailQueued(id) }));

const captacaoPublic = (await import("./captacaoPublic.ts")).default;
const { resetPublicRateLimits } = await import("./captacaoPublic.ts");
const { errorHandler } = await import("../../../../platform/http/errorHandler.ts");
const { generateToken, hashToken } = await import("../../infra/captacaoToken.ts");
const { noticeSha256 } = await import("../../application/captacaoConsent.ts");
const { setTransport } = await import("../../../../platform/mail/mailer.ts");
const fakeTransport = { send: vi.fn(async () => {}) };

const MOUNT = "/api/public/captacao";
/** Rotas por empresa: slug da empresa no caminho (a empresa Padrão, id 1, no resolver de teste). */
const BASE = `${MOUNT}/e/padrao`;
let ipSeq = 0;
let ip = "";

function app() {
  const a = new Hono();
  a.route(MOUNT, captacaoPublic);
  a.onError(errorHandler);
  return a;
}

const get = (path: string, headers: Record<string, string> = {}) =>
  app().request(`${BASE}${path}`, { headers: { "x-forwarded-for": ip, ...headers } });

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  app().request(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const book = (body: unknown = appointmentBody()) => post("/agendas/doacao-sangue/agendamentos", body);

function appointmentRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 5,
    agendaId: 1,
    status: "AGENDADO",
    slotStart: new Date(SLOT),
    slotDate: new Date("2026-11-03T00:00:00Z"),
    donorEmail: "maria@example.com",
    anonymizedAt: null,
    agenda: { slug: "doacao-sangue", name: "Doação de sangue", timezone: "America/Sao_Paulo", instructions: "Traga documento" },
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  prismaMock = createPrismaMock();
  resetPublicRateLimits();
  ip = `10.0.0.${++ipSeq}`;
  process.env.CAPTACAO_PEPPER = PEPPER;
  process.env.TRUST_PROXY = "true";
  process.env.CAPTACAO_PUBLIC_BASE_URL = "https://site.example/agendamento/{token}";
  setTransport(fakeTransport);
  notifyEmailQueued.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});

  prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow());
  prismaMock.captacaoAgenda.findMany.mockResolvedValue([{ ...agendaRow(), description: null }]);
  prismaMock.unit.findMany.mockResolvedValue([{ id: 1, name: "Hemocentro" }]);
  prismaMock.service.findMany.mockResolvedValue([{ id: 2, name: "Doação" }]);
  prismaMock.captacaoQuestionario.findUnique.mockResolvedValue(questionarioRow());
  prismaMock.$queryRaw.mockResolvedValue([{ id: 1 }]);
  prismaMock.captacaoAgendamento.findMany.mockResolvedValue([]);
  prismaMock.captacaoAgendamento.create.mockImplementation(async ({ data }: any) => ({ id: 5, ...data }));
  prismaMock.captacaoEmailOutbox.create.mockResolvedValue({ id: 1, status: "PENDING" });
  prismaMock.captacaoEmailOutbox.updateMany.mockResolvedValue({ count: 0 });
  prismaMock.captacaoResposta.deleteMany.mockResolvedValue({ count: 0 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete process.env.TRUST_PROXY;
  delete process.env.CAPTACAO_PUBLIC_BASE_URL;
  setTransport(undefined);
});

describe("GET /agendas e /agendas/:slug", () => {
  it("lista só agendas ativas, com no-store e sem cookies", async () => {
    const res = await get("/agendas");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      agendas: [
        {
          slug: "doacao-sangue",
          name: "Doação de sangue",
          description: null,
          availableSlots: expect.objectContaining({ available: expect.any(Number), total: expect.any(Number) }),
          category: { name: "Atendimento regular", description: "Agendas permanentes das unidades, o ano todo.", campaign: false },
          unit: { id: 1, name: "Hemocentro" },
          service: { id: 2, name: "Doação" },
        },
      ],
      nextCursor: null,
    });
    expect(prismaMock.captacaoAgenda.findMany.mock.calls[0][0].where).toEqual({ status: "ACTIVE" });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("cabeçalhos de segurança em toda resposta pública (sucesso e erro)", async () => {
    for (const path of ["/agendas", "/filtros", "/agendas/nao-existe", "/agendas?x=1"]) {
      const res = await get(path);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("não vaza campos além da whitelist (nem ids de agenda, capacidade, regras, políticas)", async () => {
    const body = await (await get("/agendas")).json();
    expect(Object.keys(body).sort()).toEqual(["agendas", "nextCursor"]);
    expect(Object.keys(body.agendas[0]).sort()).toEqual(["availableSlots", "category", "description", "name", "service", "slug", "unit"]);
    expect(Object.keys(body.agendas[0].category).sort()).toEqual(["campaign", "description", "name"]);
    expect(Object.keys(body.agendas[0].unit).sort()).toEqual(["id", "name"]);
    expect(Object.keys(body.agendas[0].service).sort()).toEqual(["id", "name"]);
    const json = JSON.stringify(body);
    for (const leak of ["slotCapacity", "dailyCapacity", "regras", "minAge", "status", "unitId", "serviceId", "confirmationMode"]) {
      expect(json).not.toContain(leak);
    }
    // unidade/serviço: só id e name são pedidos ao banco
    expect(prismaMock.unit.findMany.mock.calls[0][0].select).toEqual({ id: true, name: true });
    expect(prismaMock.service.findMany.mock.calls[0][0].select).toEqual({ id: true, name: true });
  });

  it("unidade/serviço inexistentes => null; busca em lote (uma consulta por tabela)", async () => {
    prismaMock.captacaoAgenda.findMany.mockResolvedValue([
      { ...agendaRow({ id: 1, slug: "a", name: "A" }), description: null },
      { ...agendaRow({ id: 2, slug: "b", name: "B", unitId: 9, serviceId: 8 }), description: null },
      { ...agendaRow({ id: 3, slug: "c", name: "C" }), description: null },
    ]);
    prismaMock.unit.findMany.mockResolvedValue([{ id: 1, name: "Hemocentro" }]);
    prismaMock.service.findMany.mockResolvedValue([]);
    const { agendas } = await (await get("/agendas")).json();
    expect(agendas.map((a: any) => [a.slug, a.unit?.id ?? null, a.service])).toEqual([
      ["a", 1, null],
      ["b", null, null],
      ["c", 1, null],
    ]);
    expect(prismaMock.unit.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.unit.findMany.mock.calls[0][0].where).toEqual({ id: { in: [1, 9] } });
    expect(prismaMock.service.findMany.mock.calls[0][0].where).toEqual({ id: { in: [2, 8] } });
  });

  it("filtros serviceId/unitId vão para a consulta (só ACTIVE)", async () => {
    expect((await get("/agendas?serviceId=2&unitId=1")).status).toBe(200);
    expect(prismaMock.captacaoAgenda.findMany.mock.calls[0][0].where).toEqual({ status: "ACTIVE", unitId: 1, serviceId: 2 });
  });

  it("validação strict: param desconhecido, inteiros inválidos, limit fora de 1..50 e cursor inválido => 400", async () => {
    const bad = [
      "?foo=1",
      "?serviceId=0",
      "?serviceId=-1",
      "?serviceId=abc",
      "?serviceId=1.5",
      "?serviceId=1e3",
      "?unitId=0",
      "?unitId=99999999999",
      "?limit=0",
      "?limit=51",
      "?limit=-1",
      "?limit=x",
      "?cursor=%25%25%25",
      "?cursor=bm90LWpzb24", // base64url de "not-json"
      `?cursor=${Buffer.from(JSON.stringify(["A", "1"])).toString("base64url")}`, // id não numérico
      `?cursor=${Buffer.from(JSON.stringify(["A", -3])).toString("base64url")}`,
      `?cursor=${"a".repeat(2049)}`,
    ];
    for (const q of bad) {
      const res = await get(`/agendas${q}`);
      expect(res.status, q).toBe(400);
      expect((await res.json()).code).toBe("VALIDATION_ERROR");
    }
    expect((await get("/agendas?limit=1")).status).toBe(200);
    expect((await get("/agendas?limit=50")).status).toBe(200);
  });

  it("paginação por (nome, id): limit, nextCursor opaco, última página com null, ordem estável", async () => {
    const rows = [
      { ...agendaRow({ id: 5, slug: "e", name: "Beta" }), description: null },
      { ...agendaRow({ id: 3, slug: "c", name: "Alfa" }), description: null },
      { ...agendaRow({ id: 4, slug: "d", name: "Alfa" }), description: null },
      { ...agendaRow({ id: 1, slug: "a", name: "Gama" }), description: null },
      { ...agendaRow({ id: 2, slug: "b", name: "Delta" }), description: null },
    ];
    prismaMock.captacaoAgenda.findMany.mockResolvedValue(rows);
    const page = async (q: string) => (await get(`/agendas${q}`)).json();

    const p1 = await page("?limit=2");
    expect(p1.agendas.map((a: any) => a.slug)).toEqual(["c", "d"]);
    expect(p1.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
    const p2 = await page(`?limit=2&cursor=${p1.nextCursor}`);
    expect(p2.agendas.map((a: any) => a.slug)).toEqual(["e", "b"]);
    const p3 = await page(`?limit=2&cursor=${p2.nextCursor}`);
    expect(p3.agendas.map((a: any) => a.slug)).toEqual(["a"]);
    expect(p3.nextCursor).toBeNull();
    // limite exato: sem página vazia extra
    expect((await page("?limit=5")).nextCursor).toBeNull();
    // padrão 20
    expect((await page("")).agendas).toHaveLength(5);
  });

  it("cursor de agenda com nome de 200 caracteres (multibyte) passa de 300 chars e ainda é aceito", async () => {
    const longName = "é".repeat(100) + "漢".repeat(100);
    const rows = [
      { ...agendaRow({ id: 1, slug: "a", name: longName }), description: null },
      { ...agendaRow({ id: 2, slug: "b", name: "Zeta" }), description: null },
    ];
    prismaMock.captacaoAgenda.findMany.mockResolvedValue(rows);
    const p1 = await (await get("/agendas?limit=1")).json();
    expect(p1.nextCursor.length).toBeGreaterThan(300);
    const res = await get(`/agendas?limit=1&cursor=${p1.nextCursor}`);
    expect(res.status).toBe(200);
  });

  it("limite padrão é 20 e cursor de item que sumiu continua válido", async () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({
      ...agendaRow({ id: i + 1, slug: `s${i + 1}`, name: `N${String(i + 1).padStart(2, "0")}` }),
      description: null,
    }));
    prismaMock.captacaoAgenda.findMany.mockResolvedValue(rows);
    const p1 = await (await get("/agendas")).json();
    expect(p1.agendas).toHaveLength(20);
    expect(p1.nextCursor).not.toBeNull();
    prismaMock.captacaoAgenda.findMany.mockResolvedValue(rows.filter((r) => r.id !== 20)); // a do cursor foi desativada
    const p2 = await (await get(`/agendas?cursor=${p1.nextCursor}`)).json();
    expect(p2.agendas.map((a: any) => a.slug)).toEqual(["s21", "s22", "s23", "s24", "s25"]);
    expect(p2.nextCursor).toBeNull();
  });

  it("GET /filtros: só serviços/unidades de agendas ativas e oferecidas, ordenados, sem dados extras", async () => {
    prismaMock.captacaoAgenda.findMany.mockResolvedValue([
      { ...agendaRow({ id: 1, slug: "a", name: "A", unitId: 1, serviceId: 2, publishedQuestionnaireId: null }), description: null },
      { ...agendaRow({ id: 2, slug: "b", name: "B", unitId: 3, serviceId: 2, publishedQuestionnaireId: null }), description: null },
      { ...agendaRow({ id: 3, slug: "c", name: "C", unitId: 4, serviceId: 7 }), description: null }, // exige saúde
    ]);
    prismaMock.unit.findMany.mockResolvedValue([
      { id: 3, name: "Zeta" },
      { id: 1, name: "Alfa" },
    ]);
    prismaMock.service.findMany.mockResolvedValue([{ id: 2, name: "Doação" }]);
    setGlobalConsent(prismaMock, { PRIVACY: PRIVACY_NOTICE, GUARDIAN: GUARDIAN_CONSENT_TEXT, HEALTH: null });
    invalidateGlobalConsentCache();
    const res = await get("/filtros");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      services: [{ id: 2, name: "Doação", agendaCount: expect.any(Number) }],
      units: [
        { id: 1, name: "Alfa" },
        { id: 3, name: "Zeta" },
      ],
    });
    // só os ids das agendas oferecidas foram consultados
    expect(prismaMock.unit.findMany.mock.calls[0][0].where).toEqual({ id: { in: [1, 3] } });
    expect(prismaMock.service.findMany.mock.calls[0][0].where).toEqual({ id: { in: [2] } });
  });

  it("GET /filtros: vazio sem agendas oferecidas e sem consultar unidades/serviços; usa o readLimiter", async () => {
    prismaMock.captacaoAgenda.findMany.mockResolvedValue([]);
    expect(await (await get("/filtros")).json()).toEqual({ services: [], units: [] });
    expect(prismaMock.unit.findMany).not.toHaveBeenCalled();
    expect(prismaMock.service.findMany).not.toHaveBeenCalled();
    for (let i = 0; i < 119; i++) await get("/filtros");
    expect((await get("/filtros")).status).toBe(429);
    expect((await get("/agendas")).status).toBe(429); // mesmo bucket "read"
  });

  it("listagem usa a MESMA regra de oferta da página/criação, agora sobre o consentimento GLOBAL", async () => {
    const candidates = [
      { ...agendaRow({ id: 1, slug: "ok", name: "A", publishedQuestionnaireId: null }), description: null },
      // questionário publicado exige o consentimento de saúde global
      { ...agendaRow({ id: 2, slug: "com-saude", name: "B" }), description: null },
      // aceita menores exige a autorização do responsável global
      { ...agendaRow({ id: 3, slug: "com-menores", name: "C", publishedQuestionnaireId: null, acceptsMinors: true }), description: null },
    ];
    prismaMock.captacaoAgenda.findMany.mockResolvedValue(candidates);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const names = async () => (await (await get("/agendas")).json()).agendas.map((a: any) => a.slug);
    const full = { PRIVACY: PRIVACY_NOTICE, HEALTH: HEALTH_CONSENT_TEXT, GUARDIAN: GUARDIAN_CONSENT_TEXT };

    expect(await names()).toEqual(["ok", "com-saude", "com-menores"]);
    for (const [texts, expected] of [
      [{ ...full, HEALTH: null }, ["ok", "com-menores"]],
      [{ ...full, GUARDIAN: null }, ["ok", "com-saude"]],
      [{ ...full, HEALTH: null, GUARDIAN: null }, ["ok"]],
      [{ ...full, PRIVACY: "a".repeat(199) }, []], // abaixo do mínimo de 200
      [{ ...full, PRIVACY: null }, []], // global vazio de aviso: tudo fora do ar (fail-closed)
    ] as const) {
      setGlobalConsent(prismaMock, texts);
      invalidateGlobalConsentCache();
      expect(await names()).toEqual(expected);
    }
    setGlobalConsent(prismaMock, null);
    invalidateGlobalConsentCache();
    expect(await names()).toEqual([]);
    // A listagem não polui o log a cada chamada; só campos de vitrine e de oferta são lidos
    expect(warn).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgenda.findMany.mock.calls[0][0].select).toMatchObject({ slug: true, publishedQuestionnaireId: true, acceptsMinors: true });
    expect(prismaMock.captacaoAgenda.findMany.mock.calls[0][0].select).not.toHaveProperty("privacyNotice");
  });

  it("global vazio tira a agenda do ar: 404 na página, na disponibilidade e no agendamento (fail-closed)", async () => {
    setGlobalConsent(prismaMock, null);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await get("/agendas/doacao-sangue")).status).toBe(404);
    expect((await get("/agendas/doacao-sangue/disponibilidade?from=2026-11-03&to=2026-11-03")).status).toBe(404);
    expect((await book()).status).toBe(404);
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
  });

  it("os GETs públicos usam cache de 30 s do global; o POST sempre lê o banco", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const reads = () => prismaMock.captacaoGlobalConsentVersion.findMany.mock.calls.length;
    expect((await get("/agendas/doacao-sangue")).status).toBe(200);
    expect((await get("/agendas/doacao-sangue")).status).toBe(200);
    expect(reads()).toBe(1);
    // O admin esvazia o global; o GET em cache ainda mostra (até o TTL), mas o POST NÃO usa o cache
    setGlobalConsent(prismaMock, null);
    expect((await get("/agendas/doacao-sangue")).status).toBe(200);
    expect((await book()).status).toBe(404);
    expect(warn).toHaveBeenCalled();
  });

  it("detalhe expõe campos, perguntas e aviso, mas NUNCA as regras de inelegibilidade", async () => {
    const res = await get("/agendas/doacao-sangue");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.fields).toEqual({ name: "REQUIRED", email: "REQUIRED", cpf: "OPTIONAL" });
    expect(body.questionario.perguntas).toEqual([
      { key: "peso_acima_50", text: "Você pesa mais de 50 kg?", helpText: null, type: "BOOLEAN", required: true, opcoes: [] },
    ]);
    // Mesmos campos de antes, agora vindos do consentimento global
    expect(body).toMatchObject({
      privacyNotice: PRIVACY_NOTICE,
      consentVersion: "G-1",
      requiresHealthConsent: true,
      healthConsentText: HEALTH_CONSENT_TEXT,
      acceptsMinors: false,
      guardianConsentText: null,
    });
    const raw = JSON.stringify(body);
    expect(raw).not.toMatch(/regras|operator|Peso mínimo|unitId|serviceId|"id"/);
  });

  it("slotIntervalMinutes público é DERIVADO: o menor intervalo entre as regras; sem regras = null", async () => {
    const rule = (id: number, slotIntervalMinutes: number) => ({ ...agendaRow().regras[0], id, slotIntervalMinutes });
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ regras: [rule(1, 60), rule(2, 20), rule(3, 45)] }));
    expect((await (await get("/agendas/doacao-sangue")).json()).slotIntervalMinutes).toBe(20);
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ regras: [] }));
    expect((await (await get("/agendas/doacao-sangue")).json()).slotIntervalMinutes).toBeNull();
  });

  it("agenda inexistente, não ativa ou slug lixo: 404 genérico", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValueOnce(null);
    expect((await get("/agendas/nao-existe")).status).toBe(404);
    prismaMock.captacaoAgenda.findUnique.mockResolvedValueOnce(agendaRow({ status: "DRAFT" }));
    const res = await get("/agendas/doacao-sangue");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Agenda não encontrada", code: "NOT_FOUND" });
    expect((await get("/agendas/DROP%20TABLE")).status).toBe(404);
  });
});

describe("GET /agendas/:slug/disponibilidade", () => {
  it("devolve blocos com vagas restantes (com a capacidade do bloco, sem contagem de ocupação)", async () => {
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([{ slotStart: new Date(SLOT), status: "AGENDADO", personKey: "x" }]);
    const res = await get("/agendas/doacao-sangue/disponibilidade?from=2026-11-03&to=2026-11-03");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.days).toHaveLength(1);
    expect(body.days[0].slots[0]).toEqual({ start: "2026-11-03T11:00:00.000Z", end: "2026-11-03T11:30:00.000Z", time: "08:00", remaining: 2, capacity: 2 });
    expect(body.days[0].slots.find((s: any) => s.start === SLOT)).toEqual({ start: SLOT, end: "2026-11-03T12:30:00.000Z", time: "09:00", remaining: 1, capacity: 2 });
    expect(JSON.stringify(body)).not.toMatch(/booked|personKey/);
  });

  it("check-in antecipado (COMPARECEU) segue ocupando: o horário some da disponibilidade; a consulta inclui COMPARECEU", async () => {
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([
      { slotStart: new Date(SLOT), status: "AGENDADO", personKey: "a" },
      { slotStart: new Date(SLOT), status: "COMPARECEU", personKey: "b" },
    ]);
    const body = await (await get("/agendas/doacao-sangue/disponibilidade?from=2026-11-03&to=2026-11-03")).json();
    // Bloco de 2: 1 AGENDADO + 1 COMPARECEU => lotado (remaining 0), não volta a ser oferecido.
    expect(body.days[0].slots.find((s: any) => s.start === SLOT)).toMatchObject({ remaining: 0, capacity: 2 });
    const where = prismaMock.captacaoAgendamento.findMany.mock.calls.at(-1)[0].where;
    expect(where.OR).toContainEqual({ status: { in: ["COMPARECEU"] } });
  });

  it("400 com fields para intervalo > 31 dias (público) ou datas inválidas", async () => {
    const res = await get("/agendas/doacao-sangue/disponibilidade?from=2026-11-01&to=2026-12-02");
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("VALIDATION_ERROR");
    expect(body.fields.to).toMatch(/31/);
    expect((await get("/agendas/doacao-sangue/disponibilidade?from=2026-11-01&to=2026-12-01")).status).toBe(200);
    expect((await get("/agendas/doacao-sangue/disponibilidade?from=x&to=y")).status).toBe(400);
  });
});

describe("POST /agendas/:slug/agendamentos", () => {
  it("201 PENDENTE_CONFIRMACAO sem token na resposta; e-mail só com o link de confirmação (mesma transação)", async () => {
    const res = await book();
    expect(res.status).toBe(201);
    const body = await res.json();
    // O token só sai no e-mail: confirmar prova o controle do endereço (double opt-in)
    expect(body).not.toHaveProperty("token");
    expect(body.emailStatus).toBe("PENDING");
    expect(body.appointment).toMatchObject({
      status: "PENDENTE_CONFIRMACAO",
      slotStart: SLOT,
      slotDate: "2026-11-03",
      confirmable: true,
      cancelable: true,
      confirmExpiresAt: new Date(NOW.getTime() + 30 * 60_000).toISOString(),
    });

    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);
    // Pendentes vencidos da agenda expiram com ela travada, antes da contagem
    expect(prismaMock.captacaoAgendamento.updateMany.mock.calls[0][0]).toEqual({
      where: { agendaId: 1, status: "PENDENTE_CONFIRMACAO", confirmExpiresAt: { lte: NOW } },
      data: { status: "EXPIRADO" },
    });
    const data = prismaMock.captacaoAgendamento.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      status: "PENDENTE_CONFIRMACAO",
      confirmExpiresAt: new Date(NOW.getTime() + 30 * 60_000),
      healthConsentAt: NOW,
      healthConsentSha256: noticeSha256(HEALTH_CONSENT_TEXT),
      guardianConsentAt: null,
      guardianConsentSha256: null,
    });
    expect(data).not.toHaveProperty("token");
    expect(data.personKey).toMatch(/^[a-f0-9]{64}$/);
    expect(data.ipHash).toMatch(/^[a-f0-9]{64}$/);
    expect(data.ipHash).not.toContain(ip);
    expect(data.respostas.create).toEqual([{ perguntaId: 100, value: true }]);
    const outbox = prismaMock.captacaoEmailOutbox.create.mock.calls[0][0].data;
    expect(outbox).toMatchObject({ kind: "CONFIRMATION_REQUEST", status: "PENDING", agendamentoId: 5, toEmail: "maria@example.com" });
    expect(outbox.subject).toBe("Confirme seu agendamento - Doação de sangue");
    const token = /https:\/\/site\.example\/agendamento\/([A-Za-z0-9_-]{43})/.exec(outbox.textBody)?.[1];
    expect(token && hashToken(token)).toBe(data.tokenHash);
    // Só o link: sem instruções nem nome do doador (o endereço ainda não foi verificado)
    expect(outbox.htmlBody).not.toContain("Traga documento com foto");
    expect(outbox.textBody).not.toContain("Maria");
    expect(outbox.textBody).toContain("terça-feira, 03/11/2026 às 09:00");
    // Tentativa imediata só depois do commit, com o id do outbox
    expect(notifyEmailQueued).toHaveBeenCalledWith(1);
    expect(fakeTransport.send).not.toHaveBeenCalled();
  });

  it("convocacaoToken (link da convocação por WhatsApp): marca o link como usado na MESMA transação, pelo hash, na empresa do caminho e só se ativo", async () => {
    const cv = generateToken();
    const res = await book(appointmentBody({ convocacaoToken: cv }));
    expect(res.status).toBe(201);
    const marcar = prismaMock.hemovidaConvocacaoConversa.updateMany;
    expect(marcar).toHaveBeenCalledTimes(1);
    expect(marcar).toHaveBeenCalledWith({
      where: { linkTokenHash: hashToken(cv), empresaOperadoraId: 1, linkExpiraEm: { gt: NOW }, linkUsadoEm: null },
      data: { linkUsadoEm: NOW },
    });
    expect(JSON.stringify(marcar.mock.calls[0][0])).not.toContain(cv); // o token em claro nunca vai ao banco
    // depois do agendamento gravado (falha antes => rollback, nada marcado)
    expect(prismaMock.captacaoAgendamento.create.mock.invocationCallOrder[0]).toBeLessThan(marcar.mock.invocationCallOrder[0]);
  });

  it("convocacaoToken é opcional: ausente ou mal formado não consulta a conversa e o agendamento segue; não-string => 400", async () => {
    expect((await book()).status).toBe(201);
    expect((await book(appointmentBody({ convocacaoToken: "curto" }))).status).toBe(201);
    expect(prismaMock.hemovidaConvocacaoConversa.updateMany).not.toHaveBeenCalled();
    expect((await book(appointmentBody({ convocacaoToken: 123 }))).status).toBe(400);
    expect((await book(appointmentBody({ convocacaoToken: "x".repeat(129) }))).status).toBe(400);
  });

  it("convocacaoToken vencido/já usado/de outra empresa (nenhuma linha marcada): agendamento segue normalmente", async () => {
    prismaMock.hemovidaConvocacaoConversa.updateMany.mockResolvedValue({ count: 0 });
    expect((await book(appointmentBody({ convocacaoToken: generateToken() }))).status).toBe(201);
    expect(prismaMock.captacaoAgendamento.create).toHaveBeenCalledTimes(1);
  });

  it("falha ao gravar o agendamento: o link da convocação não é marcado", async () => {
    prismaMock.captacaoAgendamento.create.mockRejectedValue(new Error("boom"));
    expect((await book(appointmentBody({ convocacaoToken: generateToken() }))).status).toBe(500);
    expect(prismaMock.hemovidaConvocacaoConversa.updateMany).not.toHaveBeenCalled();
  });

  it("CAPTACAO_PUBLIC_CONFIRM_URL (opcional) é a base do link de confirmação", async () => {
    process.env.CAPTACAO_PUBLIC_CONFIRM_URL = "https://site.example/confirmar/{token}";
    try {
      expect((await book()).status).toBe(201);
      expect(prismaMock.captacaoEmailOutbox.create.mock.calls[0][0].data.textBody).toMatch(/https:\/\/site\.example\/confirmar\/[A-Za-z0-9_-]{43}/);
    } finally {
      delete process.env.CAPTACAO_PUBLIC_CONFIRM_URL;
    }
  });

  it("mailer desabilitado (sem SMTP_HOST): 503 MAILER_DISABLED e nada fica (sem vaga presa a pedido inconfirmável)", async () => {
    setTransport(null);
    prismaMock.captacaoEmailOutbox.create.mockImplementation(async ({ data }: any) => ({ id: 1, status: data.status, lastError: null }));
    const res = await book();
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("MAILER_DISABLED");
    expect(notifyEmailQueued).not.toHaveBeenCalled();
  });

  it("falha na transação (ex.: lotou) não dispara envio", async () => {
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([{ slotStart: new Date(SLOT), status: "AGENDADO", personKey: "a" }, { slotStart: new Date(SLOT), status: "AGENDADO", personKey: "b" }]);
    expect((await book()).status).toBe(409);
    expect(notifyEmailQueued).not.toHaveBeenCalled();
  });

  it("agenda sem questionário publicado e CPF opcional informado: grava CPF só em dígitos, sem respostas", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ publishedQuestionnaireId: null }));
    const res = await book(appointmentBody({ answers: {}, donor: { name: "Maria Silva", email: "maria@example.com", cpf: "123.456.789-09" } }));
    expect(res.status).toBe(201);
    const data = prismaMock.captacaoAgendamento.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ donorCpf: "12345678909", questionarioId: null, donorPhone: null, donorBirthDate: null });
    expect(data.respostas.create).toEqual([]);
    expect(prismaMock.captacaoQuestionario.findUnique).not.toHaveBeenCalled();
  });

  it("sem e-mail para enfileirar o pedido é desfeito (503), nunca um pendente inconfirmável", async () => {
    prismaMock.captacaoAgendamento.create.mockImplementation(async ({ data }: any) => ({ id: 5, ...data, donorEmail: null }));
    const res = await book();
    expect(res.status).toBe(503);
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
    expect(notifyEmailQueued).not.toHaveBeenCalled();
  });

  it("healthConsent: com questionário publicado é obrigatório (true); sem questionário é opcional", async () => {
    const missing = await book(appointmentBody({ healthConsent: undefined }));
    expect(missing.status).toBe(400);
    expect((await missing.json()).fields.healthConsent).toMatch(/dados de saúde/);
    expect((await book(appointmentBody({ healthConsent: false }))).status).toBe(400);
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();

    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ publishedQuestionnaireId: null, healthConsentText: null }));
    const res = await book(appointmentBody({ answers: {}, healthConsent: undefined }));
    expect(res.status).toBe(201);
    expect(prismaMock.captacaoAgendamento.create.mock.calls[0][0].data).toMatchObject({ healthConsentAt: null, healthConsentSha256: null });
  });

  it("400 com fields: e-mail inválido, consentimento ausente, campo não pedido pela agenda", async () => {
    const res = await book(appointmentBody({ donor: { name: "M", email: "x", phone: "11999999999" }, consent: false }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("VALIDATION_ERROR");
    expect(Object.keys(body.fields)).toEqual(expect.arrayContaining(["donor.email", "consent"]));
    expect(JSON.stringify(body.fields)).toMatch(/phone|Unrecognized/);
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
  });

  it("400 para resposta faltando e JSON malformado", async () => {
    const missing = await book(appointmentBody({ answers: {} }));
    expect(missing.status).toBe(400);
    expect((await missing.json()).fields).toEqual({ "answers.peso_acima_50": "Resposta obrigatória" });
    const bad = await book("{nao-e-json");
    expect(bad.status).toBe(400);
    expect((await bad.json()).code).toBe("INVALID_JSON");
  });

  it("422 INELIGIBLE sem persistir nada e sem revelar a regra", async () => {
    const res = await book(appointmentBody({ answers: { peso_acima_50: false } }));
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.code).toBe("INELIGIBLE");
    expect(JSON.stringify(body)).not.toMatch(/Peso mínimo|peso_acima_50|EQ/);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
  });

  it("409 SLOT_FULL quando o bloco lotou", async () => {
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([
      { slotStart: new Date(SLOT), status: "AGENDADO", personKey: "a" },
      { slotStart: new Date(SLOT), status: "AGENDADO", personKey: "b" },
    ]);
    const res = await book();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("SLOT_FULL");
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
  });

  it("duplicidade (checagem e corrida pega pelo índice P2002) => MESMO 201 de um pedido novo, sem gravar nem token", async () => {
    const other = "2026-11-03T13:00:00.000Z";
    const fresh = await book(appointmentBody({ slotStart: other }));
    expect(fresh.status).toBe(201);
    const freshBody = await fresh.json();
    const personKey = prismaMock.captacaoAgendamento.create.mock.calls[0][0].data.personKey;
    prismaMock.captacaoAgendamento.create.mockClear();

    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([{ slotStart: new Date(SLOT), status: "AGENDADO", personKey }]);
    prismaMock.captacaoAgendamento.findFirst.mockResolvedValue({
      id: 9,
      status: "AGENDADO",
      slotStart: new Date(SLOT),
      donorEmail: "maria@example.com",
    });
    const dup = await book(appointmentBody({ slotStart: other }));
    expect(dup.status).toBe(201);
    expect(await dup.json()).toEqual(freshBody);
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();

    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([]);
    prismaMock.captacaoAgendamento.create.mockRejectedValue(
      Object.assign(new Error("Unique constraint failed on donor_email maria@example.com"), { code: "P2002", name: "PrismaClientKnownRequestError" }),
    );
    const race = await book(appointmentBody({ slotStart: other }));
    expect(race.status).toBe(201);
    expect(await race.json()).toEqual(freshBody);
  });

  it("400 INVALID_SLOT para horário fora da agenda; 409 CONSENT_OUTDATED para aviso antigo", async () => {
    const off = await book(appointmentBody({ slotStart: "2026-11-03T20:00:00.000Z" }));
    expect(off.status).toBe(400);
    expect((await off.json()).code).toBe("INVALID_SLOT");
    const old = await book(appointmentBody({ consentVersion: "G-0" }));
    expect(old.status).toBe(409);
    // A versão vigente vem no corpo para o site recarregar o aviso novo
    expect(await old.json()).toMatchObject({ code: "CONSENT_OUTDATED", currentVersion: "G-1", fields: { consentVersion: expect.any(String) } });
  });

  it("409 AGENDA_CHANGED se o questionário publicado mudou entre a validação e o lock", async () => {
    prismaMock.captacaoAgenda.findUnique
      .mockResolvedValueOnce(agendaRow())
      .mockResolvedValueOnce(agendaRow({ publishedQuestionnaireId: 11 }));
    const res = await book();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("AGENDA_CHANGED");
  });

  it("honeypot novo (contact_ref) preenchido: 201 falso e nada gravado", async () => {
    const res = await book(appointmentBody({ contact_ref: "http://spam.example", donor: { name: "x", email: "y" } }));
    expect(res.status).toBe(201);
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
  });

  it("honeypot legado (website) preenchido: 201 com formato de sucesso e NADA gravado", async () => {
    const res = await book(appointmentBody({ website: "http://spam.example", donor: { name: "x", email: "y" } }));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).not.toHaveProperty("token");
    expect(body.emailStatus).toBe("PENDING");
    expect(body.appointment).toMatchObject({ status: "PENDENTE_CONFIRMACAO", confirmable: true });
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
  });

  it("413 acima de 16 KB", async () => {
    const res = await book(appointmentBody({ donor: { name: "x".repeat(17 * 1024), email: "a@b.co" } }));
    expect(res.status).toBe(413);
    expect((await res.json()).code).toBe("PAYLOAD_TOO_LARGE");
  });

  it("429 com Retry-After por IP (10 por 10 min)", async () => {
    for (let i = 0; i < 10; i++) await book(appointmentBody({ consent: false }));
    const res = await book();
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await res.json()).code).toBe("RATE_LIMITED");
  });

  it("429 por pessoa+rede na mesma agenda (inclui inelegíveis); outra rede não é bloqueada por terceiros", async () => {
    ip = "10.9.9.1";
    for (let i = 0; i < 5; i++) {
      expect((await book(appointmentBody({ answers: { peso_acima_50: false } }))).status).toBe(422);
    }
    const res = await book();
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBeTruthy();
    // O titular, de outra rede, não fica travado pelo abuso de quem só conhece o e-mail/CPF dele
    ip = "10.9.9.99";
    expect((await book()).status).toBe(201);
  });

  it("limite por pessoa só conta corpos que passaram da validação do schema", async () => {
    ip = "10.9.8.1";
    for (let i = 0; i < 8; i++) {
      expect((await book(appointmentBody({ donor: { name: "Maria Silva", email: "nao-e-email" } }))).status).toBe(400);
    }
    expect((await book()).status).toBe(201);
  });

  it("503 sem CAPTACAO_PEPPER configurado (sem fallback inseguro)", async () => {
    delete process.env.CAPTACAO_PEPPER;
    const res = await book();
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("SERVICE_UNAVAILABLE");
  });

  it("erro inesperado do Prisma: 500 genérico, sem mensagem/valores na resposta nem no log", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    prismaMock.captacaoAgendamento.create.mockRejectedValue(
      Object.assign(new Error("Invalid `prisma.create()` donorEmail: maria@example.com"), { name: "PrismaClientValidationError" }),
    );
    const res = await book();
    expect(res.status).toBe(500);
    const raw = JSON.stringify(await res.json());
    expect(raw).not.toContain("maria@example.com");
    expect(errorSpy.mock.calls.flat().join(" ")).not.toContain("maria@example.com");
  });
});

describe("GET /agendamentos/:token e POST /agendamentos/:token/cancelar", () => {
  const token = generateToken();

  it("token mal formado ou inexistente: 404 genérico sem consultar com lixo", async () => {
    const bad = await get("/agendamentos/abc");
    expect(bad.status).toBe(404);
    expect(prismaMock.captacaoAgendamento.findUnique).not.toHaveBeenCalled();

    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(null);
    const missing = await get(`/agendamentos/${token}`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "Agendamento não encontrado", code: "NOT_FOUND" });
    expect((await post(`/agendamentos/${token}/cancelar`, {})).status).toBe(404);
  });

  it("consulta pelo hash do token, sem dados pessoais na resposta", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(appointmentRow({ donorName: "Maria", donorCpf: "12345678909" }));
    const res = await get(`/agendamentos/${token}`);
    expect(res.status).toBe(200);
    expect(prismaMock.captacaoAgendamento.findUnique.mock.calls[0][0].where).toEqual({ tokenHash: hashToken(token) });
    const raw = JSON.stringify(await res.json());
    expect(raw).not.toMatch(/Maria|maria@|12345678909|personKey|tokenHash/);
  });

  it("anonimizado => 404", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(appointmentRow({ anonymizedAt: NOW }));
    expect((await get(`/agendamentos/${token}`)).status).toBe(404);
  });

  it("cancela e enfileira CANCELLATION; repetir é idempotente (sem novo e-mail)", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValueOnce(appointmentRow()).mockResolvedValueOnce(appointmentRow({ status: "CANCELADO" }));
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValue({ count: 1 });
    const res = await post(`/agendamentos/${token}/cancelar`, {});
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe("CANCELADO");
    // Condição "ainda no futuro" vai no próprio UPDATE (sem janela de corrida com o horário)
    expect(prismaMock.captacaoAgendamento.updateMany.mock.calls[0][0].where).toEqual({ id: 5, status: "AGENDADO", slotStart: { gt: NOW } });
    expect(prismaMock.captacaoResposta.deleteMany).toHaveBeenCalledWith({ where: { agendamentoId: { in: [5] } } });
    // Os dois e-mails com o link do token (pedido de confirmação e confirmação) perdem o corpo
    expect(prismaMock.captacaoEmailOutbox.updateMany.mock.calls[0][0].where).toMatchObject({
      kind: { in: ["CONFIRMATION_REQUEST", "CONFIRMATION"] },
      status: "PENDING",
    });
    const outbox = prismaMock.captacaoEmailOutbox.create.mock.calls[0][0].data;
    expect(outbox).toMatchObject({ kind: "CANCELLATION", agendamentoId: 5, status: "PENDING" });
    expect(outbox.subject).toBe("Agendamento cancelado - Doação de sangue");
    expect(outbox.textBody).not.toContain(token);
    expect(notifyEmailQueued).toHaveBeenCalledWith(1);

    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(appointmentRow({ status: "CANCELADO" }));
    const again = await post(`/agendamentos/${token}/cancelar`, {});
    expect(again.status).toBe(200);
    expect(prismaMock.captacaoEmailOutbox.create).toHaveBeenCalledTimes(1);
  });

  it("409 NOT_CANCELLABLE para horário passado ou presença registrada", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(appointmentRow({ slotStart: new Date("2026-11-01T12:00:00Z") }));
    const past = await post(`/agendamentos/${token}/cancelar`, {});
    expect(past.status).toBe(409);
    expect((await past.json()).code).toBe("NOT_CANCELLABLE");

    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(appointmentRow({ status: "COMPARECEU" }));
    expect((await post(`/agendamentos/${token}/cancelar`, {})).status).toBe(409);
  });

  it("corrida: outro processo marcou presença entre a leitura e o update => 409", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValueOnce(appointmentRow()).mockResolvedValueOnce(appointmentRow({ status: "FALTOU" }));
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValue({ count: 0 });
    expect((await post(`/agendamentos/${token}/cancelar`, {})).status).toBe(409);
  });

  it("429 com Retry-After na rota de token", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(null);
    for (let i = 0; i < 30; i++) await get(`/agendamentos/${token}`);
    const res = await get(`/agendamentos/${token}`);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBeTruthy();
  });
});
