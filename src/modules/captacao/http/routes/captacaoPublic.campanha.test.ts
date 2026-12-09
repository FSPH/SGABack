import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { createPrismaMock } from "../../../../test/prismaMock.ts";
import { NOW, PEPPER, SLOT, agendaRow, appointmentBody, questionarioRow } from "../../../../test/captacaoFixtures.ts";

// Público: a campanha vinculada LIMITA a agenda (período e status) e só expõe { name, publicText, startsOn, endsOn }.
let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", async () => ({
  db: () => prismaMock,
  dbUnscoped: (await import("../../../../test/publicTenantFake.ts")).dbUnscopedFake,
}));
vi.mock("../../infra/emailWorker.ts", () => ({ notifyEmailQueued: vi.fn() }));

const captacaoPublic = (await import("./captacaoPublic.ts")).default;
const { resetPublicRateLimits } = await import("./captacaoPublic.ts");
const { errorHandler } = await import("../../../../platform/http/errorHandler.ts");
const { setTransport } = await import("../../../../platform/mail/mailer.ts");
const { invalidateAvailability } = await import("../../application/captacaoAvailabilityCache.ts");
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
const get = (path: string) => app().request(`${BASE}${path}`, { headers: { "x-forwarded-for": ip } });
const book = (body: unknown = appointmentBody()) =>
  app().request(`${BASE}/agendas/doacao-sangue/agendamentos`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify(body),
  });

// NOW = 02/11/2026 09:00 em São Paulo; SLOT = 03/11/2026 09:00.
const campanha = (over: Record<string, unknown> = {}) => ({
  name: "Novembro Vermelho",
  publicText: "Doe sangue, salve vidas",
  status: "ACTIVE",
  startsOn: new Date("2026-11-01T00:00:00Z"),
  endsOn: new Date("2026-11-30T00:00:00Z"),
  ...over,
});
const linked = (over: Record<string, unknown> = {}) => agendaRow({ campanhaId: 1, campanha: campanha(over) });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  prismaMock = createPrismaMock();
  invalidateAvailability();
  resetPublicRateLimits();
  ip = `10.1.0.${++ipSeq}`;
  process.env.CAPTACAO_PEPPER = PEPPER;
  process.env.TRUST_PROXY = "true";
  process.env.CAPTACAO_PUBLIC_BASE_URL = "https://site.example/agendamento/{token}";
  setTransport(fakeTransport);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked());
  prismaMock.captacaoAgenda.findMany.mockResolvedValue([{ ...linked(), description: null }]);
  prismaMock.unit.findMany.mockResolvedValue([{ id: 1, name: "Hemocentro" }]);
  prismaMock.service.findMany.mockResolvedValue([{ id: 2, name: "Doação" }]);
  prismaMock.captacaoQuestionario.findUnique.mockResolvedValue(questionarioRow());
  prismaMock.$queryRaw.mockResolvedValue([{ id: 1 }]);
  prismaMock.captacaoAgendamento.findMany.mockResolvedValue([]);
  prismaMock.captacaoAgendamento.create.mockImplementation(async ({ data }: any) => ({ id: 5, ...data }));
  prismaMock.captacaoEmailOutbox.create.mockResolvedValue({ id: 1, status: "PENDING" });
  prismaMock.captacaoEmailOutbox.updateMany.mockResolvedValue({ count: 0 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete process.env.TRUST_PROXY;
  delete process.env.CAPTACAO_PUBLIC_BASE_URL;
  setTransport(undefined);
});

describe("JSON público da agenda: campaign (whitelist)", () => {
  it("agenda de campanha ACTIVE: só { name, publicText, startsOn, endsOn }", async () => {
    const res = await get("/agendas/doacao-sangue");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.campaign).toEqual({ name: "Novembro Vermelho", publicText: "Doe sangue, salve vidas", startsOn: "2026-11-01", endsOn: "2026-11-30" });
    expect(Object.keys(body.campaign).sort()).toEqual(["endsOn", "name", "publicText", "startsOn"]);
  });

  it("nada de meta, coordenação, orçamento, notas, ids ou status da campanha vaza no JSON público", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(
      linked({ goalDonors: 500, coordinatorName: "Ana", coordinatorEmail: "ana@x.example", budgetPlanned: 99, internalNotes: "segredo", campaignCode: "NV-1", utmSource: "x" }),
    );
    const json = JSON.stringify(await (await get("/agendas/doacao-sangue")).json());
    for (const leak of ["goalDonors", "coordinator", "ana@x.example", "budget", "internalNotes", "segredo", "campaignCode", "NV-1", "utm", "campanhaId", "indicators"]) {
      expect(json, leak).not.toContain(leak);
    }
  });

  it("agenda avulsa: campaign null", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow());
    expect((await (await get("/agendas/doacao-sangue")).json()).campaign).toBeNull();
  });

  it("publicText ausente vira null", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked({ publicText: null }));
    expect((await (await get("/agendas/doacao-sangue")).json()).campaign.publicText).toBeNull();
  });
});

describe("a campanha limita a oferta: 404 fail-closed (página, disponibilidade, POST e vitrine)", () => {
  const closed: Array<[string, Record<string, unknown>]> = [
    ["PAUSED", { status: "PAUSED" }],
    ["DRAFT", { status: "DRAFT" }],
    ["CANCELLED", { status: "CANCELLED" }],
    ["ENDED", { status: "ENDED" }],
    ["ACTIVE com fim passado (ENDED derivado)", { endsOn: new Date("2026-11-01T00:00:00Z") }],
    ["ACTIVE antes do início", { startsOn: new Date("2026-11-10T00:00:00Z") }],
    // NOW = 2026-11-02T12:00:00Z
    ["janela de inscrição ainda não abriu (um instante antes)", { bookingOpensAt: new Date("2026-11-02T12:00:00.001Z") }],
    ["janela de inscrição já fechou (um instante depois)", { bookingClosesAt: new Date("2026-11-02T11:59:59.999Z") }],
  ];

  it.each(closed)("%s: 404 na página, na disponibilidade e no POST (nada gravado)", async (_label, over) => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked(over));
    expect((await get("/agendas/doacao-sangue")).status).toBe(404);
    expect((await get("/agendas/doacao-sangue/disponibilidade?from=2026-11-03&to=2026-11-03")).status).toBe(404);
    const res = await book();
    expect(res.status).toBe(404);
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
  });

  it.each(closed)("%s: a agenda some da vitrine e dos filtros", async (_label, over) => {
    prismaMock.captacaoAgenda.findMany.mockResolvedValue([{ ...linked(over), description: null }]);
    expect(await (await get("/agendas")).json()).toEqual({ agendas: [], nextCursor: null });
    expect(await (await get("/filtros")).json()).toEqual({ services: [], units: [] });
  });

  it("campanha ACTIVE dentro do período: aparece na vitrine; no último dia do período ainda vale", async () => {
    prismaMock.captacaoAgenda.findMany.mockResolvedValue([{ ...linked(), description: null }]);
    expect((await (await get("/agendas")).json()).agendas).toHaveLength(1);
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked({ endsOn: new Date("2026-11-02T00:00:00Z") }));
    expect((await get("/agendas/doacao-sangue")).status).toBe(200);
  });

  it("a mesma agenda SEM campanha continua oferecida (regressão)", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow());
    expect((await get("/agendas/doacao-sangue")).status).toBe(200);
  });

  it("a listagem pede a campanha ao banco (select), para a regra de oferta ser a mesma da página", async () => {
    await get("/agendas");
    const select = prismaMock.captacaoAgenda.findMany.mock.calls[0][0].select;
    expect(select.campanha).toBeTruthy();
    expect(select.timezone).toBe(true);
  });
});

describe("janela de inscrição em instante: bordas e cache de disponibilidade", () => {
  const AVAIL = "/agendas/doacao-sangue/disponibilidade?from=2026-11-03&to=2026-11-03";

  it("no instante exato de abrir e de fechar a oferta ainda vale (página, disponibilidade e POST)", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked({ bookingOpensAt: NOW, bookingClosesAt: NOW }));
    expect((await get("/agendas/doacao-sangue")).status).toBe(200);
    expect((await get(AVAIL)).status).toBe(200);
    expect((await book()).status).toBe(201);
  });

  it("o cache nunca serve vagas depois de a janela fechar: o instante é reavaliado a cada leitura", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked({ bookingClosesAt: new Date(NOW.getTime() + 60_000) }));
    expect((await get(AVAIL)).status).toBe(200);
    expect((await get(AVAIL)).status).toBe(200); // segunda leitura vem do cache
    vi.setSystemTime(new Date(NOW.getTime() + 60_001));
    expect((await get(AVAIL)).status).toBe(404);
  });

  it("janela que só abre depois: o cache de antes da abertura não existe; ao abrir passa a servir", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked({ bookingOpensAt: new Date(NOW.getTime() + 60_000) }));
    expect((await get(AVAIL)).status).toBe(404);
    vi.setSystemTime(new Date(NOW.getTime() + 60_000));
    expect((await get(AVAIL)).status).toBe(200);
  });

  it("janela fechada ENTRE a validação e o lock: o POST é recusado sob o lock (404), nada gravado", async () => {
    let calls = 0;
    prismaMock.captacaoAgenda.findUnique.mockImplementation(async () =>
      ++calls === 1 ? linked() : linked({ bookingClosesAt: new Date(NOW.getTime() - 1) }),
    );
    expect((await book()).status).toBe(404);
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
  });
});

describe("disponibilidade e POST respeitam a janela da campanha", () => {
  it("disponibilidade: só os dias do período (interseção com as regras e maxAdvanceDays)", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(
      linked({ startsOn: new Date("2026-11-02T00:00:00Z"), endsOn: new Date("2026-11-04T00:00:00Z") }),
    );
    const res = await get("/agendas/doacao-sangue/disponibilidade?from=2026-11-02&to=2026-11-10");
    const body = await res.json();
    expect(body.days.map((d: any) => d.date)).toEqual(["2026-11-02", "2026-11-03", "2026-11-04"]);
  });

  it("agenda SEM campanha: janela de sempre (hoje .. +30 dias)", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow());
    const body = await (await get("/agendas/doacao-sangue/disponibilidade?from=2026-11-02&to=2026-11-04")).json();
    expect(body.days.map((d: any) => d.date)).toEqual(["2026-11-02", "2026-11-03", "2026-11-04"]);
  });

  it("POST com horário fora do período da campanha => 400 INVALID_SLOT, nada gravado", async () => {
    // campanha ainda ofertada hoje (02/11) mas que termina ANTES do SLOT (03/11): a página segue 200 e o horário é recusado
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(
      linked({ startsOn: new Date("2026-11-02T00:00:00Z"), endsOn: new Date("2026-11-02T00:00:00Z") }),
    );
    const res = await book();
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("INVALID_SLOT");
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
  });

  it("POST dentro do período => 201; a ordem de lock é head (SHARE) -> campanha (SHARE) -> agenda (FOR UPDATE)", async () => {
    const res = await book();
    expect(res.status).toBe(201);
    expect(prismaMock.captacaoAgendamento.create).toHaveBeenCalledTimes(1);
    expect(prismaMock.lockLog.filter((l: string) => l !== "head:READ")).toEqual(["head:SHARE", "campanha:SHARE", "agenda:UPDATE"]);
    // a campanha não grava nada no agendamento: vínculo só por agendaId
    const data = prismaMock.captacaoAgendamento.create.mock.calls[0][0].data;
    expect(data.agendaId).toBe(1);
    expect(JSON.stringify(Object.keys(data))).not.toMatch(/campan|campaign/i);
    expect(SLOT).toBe(appointmentBody().slotStart);
  });

  it("agenda avulsa não toma o lock da campanha", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow());
    expect((await book()).status).toBe(201);
    expect(prismaMock.lockLog.filter((l: string) => l !== "head:READ")).toEqual(["head:SHARE", "agenda:UPDATE"]);
  });

  it("campanha pausada ENTRE a validação e o lock: o POST é recusado sob o lock (404), nada gravado", async () => {
    let calls = 0;
    prismaMock.captacaoAgenda.findUnique.mockImplementation(async () => (++calls === 1 ? linked() : linked({ status: "PAUSED" })));
    const res = await book();
    expect(res.status).toBe(404);
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
  });
});

describe("bordas do período no fuso da AGENDA (não no do servidor/UTC)", () => {
  // 03/11 01:30Z = 02/11 22:30 em São Paulo: o dia local ainda é 02/11, embora em UTC já seja 03/11.
  const NIGHT = new Date("2026-11-03T01:30:00.000Z");

  it("startsOn = 03/11 e hoje (SP) = 02/11: a campanha ainda não começou => 404 na página, disponibilidade e POST", async () => {
    vi.setSystemTime(NIGHT);
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked({ startsOn: new Date("2026-11-03T00:00:00Z") }));
    expect((await get("/agendas/doacao-sangue")).status).toBe(404);
    expect((await get("/agendas/doacao-sangue/disponibilidade?from=2026-11-03&to=2026-11-03")).status).toBe(404);
    expect((await book()).status).toBe(404);
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
  });

  it("endsOn = 02/11 e hoje (SP) = 02/11 (UTC já é 03/11): último dia, ainda oferecida", async () => {
    vi.setSystemTime(NIGHT);
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked({ endsOn: new Date("2026-11-02T00:00:00Z") }));
    expect((await get("/agendas/doacao-sangue")).status).toBe(200);
  });

  it("endsOn = 01/11 e hoje (SP) = 02/11: terminou ontem (ENDED derivado) => 404", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked({ endsOn: new Date("2026-11-01T00:00:00Z") }));
    expect((await get("/agendas/doacao-sangue")).status).toBe(404);
  });

  it("startsOn = hoje (02/11): primeiro dia já oferece vagas, e nenhuma data anterior ao início aparece", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked({ startsOn: new Date("2026-11-02T00:00:00Z") }));
    const body = await (await get("/agendas/doacao-sangue/disponibilidade?from=2026-11-02&to=2026-11-03")).json();
    expect(body.days.map((d: any) => d.date)).toEqual(["2026-11-02", "2026-11-03"]);
  });
});

describe("campanha pausada: POST 404 mesmo com o horário válido e sem nada gravado", () => {
  it("PAUSED desde o início: 404 e nenhum lock de agenda/escrita", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked({ status: "PAUSED" }));
    const res = await book();
    expect(res.status).toBe(404);
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
    expect(prismaMock.lockLog).not.toContain("agenda:UPDATE");
  });

  it("reativada (ACTIVE) volta a aceitar o POST: a recusa não é permanente nem cacheada", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked({ status: "PAUSED" }));
    expect((await book()).status).toBe(404);
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked({ status: "ACTIVE" }));
    expect((await book()).status).toBe(201);
  });
});
