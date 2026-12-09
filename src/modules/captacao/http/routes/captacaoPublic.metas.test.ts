import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { createPrismaMock, setGlobalConsent } from "../../../../test/prismaMock.ts";
import { HEALTH_CONSENT_TEXT, NOW, PEPPER, PRIVACY_NOTICE, SLOT, agendaRow, appointmentBody, questionarioRow } from "../../../../test/captacaoFixtures.ts";
import { createHash } from "node:crypto";

// Público: perguntas de meta/situação da campanha no agendamento (whitelist: nunca alvo numérico nem prioritária),
// gravação das respostas e limpeza no cancelamento/exclusão.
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
const { generateToken } = await import("../../infra/captacaoToken.ts");
const { anonymizeInTx } = await import("../../infra/captacaoRetention.ts");

const MOUNT = "/api/public/captacao";
/** Rotas por empresa: slug da empresa no caminho (a empresa Padrão, id 1, no resolver de teste). */
const BASE = `${MOUNT}/e/padrao`;
let ipSeq = 0;
let ip = "";
const fakeTransport = { send: vi.fn(async () => {}) };

function request(method: string, path: string, body?: unknown) {
  const a = new Hono();
  a.route(MOUNT, captacaoPublic);
  a.onError(errorHandler);
  return a.request(`${BASE}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const get = (path: string) => request("GET", path);
const book = (body: unknown = appointmentBody()) => request("POST", "/agendas/doacao-sangue/agendamentos", body);

const campanha = { name: "Novembro Vermelho", publicText: "Doe sangue", status: "ACTIVE", startsOn: new Date("2026-11-01T00:00:00Z"), endsOn: new Date("2026-11-30T00:00:00Z") };
const linked = () => agendaRow({ campanhaId: 1, campanha });

// Alvos e prioritárias existem nos dados (gestão) e NÃO podem aparecer no JSON público.
const metas = [
  {
    id: 1,
    campanhaId: 1,
    nome: "Tipo sanguíneo",
    tipoResposta: "LISTA",
    perguntar: true,
    perguntaTexto: "Qual seu tipo sanguíneo?",
    obrigatoria: true,
    ordem: 0,
    opcoes: [
      { id: 10, metaId: 1, nome: "O-", meta: 4321, prioritaria: true, ordem: 0 },
      { id: 11, metaId: 1, nome: "A+", meta: null, prioritaria: false, ordem: 1 },
    ],
  },
  {
    id: 2,
    campanhaId: 1,
    nome: "META INTERNA OCULTA",
    tipoResposta: "SIM_NAO",
    perguntar: false,
    perguntaTexto: "pergunta oculta",
    obrigatoria: false,
    ordem: 1,
    opcoes: [
      { id: 20, metaId: 2, nome: "Sim", meta: 777, prioritaria: true, ordem: 0 },
      { id: 21, metaId: 2, nome: "Não", meta: null, prioritaria: false, ordem: 1 },
    ],
  },
  {
    id: 3,
    campanhaId: 1,
    nome: "Primeira doação",
    tipoResposta: "SIM_NAO",
    perguntar: true,
    perguntaTexto: "É a sua primeira doação?",
    obrigatoria: false,
    ordem: 2,
    opcoes: [
      { id: 30, metaId: 3, nome: "Sim", meta: 55, prioritaria: false, ordem: 0 },
      { id: 31, metaId: 3, nome: "Não", meta: null, prioritaria: false, ordem: 1 },
    ],
  },
];
const situacoes = [
  { id: 5, campanhaId: 1, nome: "Plaquetas em estoque crítico", meta: 99887, perguntar: true, perguntaTexto: "Já doou plaquetas?", ordem: 0 },
  { id: 6, campanhaId: 1, nome: "SITUAÇÃO OCULTA", meta: 1, perguntar: false, perguntaTexto: "oculta", ordem: 1 },
];
const answers = { metas: { "1": 10, "3": 30 }, situacoes: { "5": true } };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  prismaMock = createPrismaMock();
  invalidateAvailability();
  resetPublicRateLimits();
  ip = `10.2.0.${++ipSeq}`;
  process.env.CAPTACAO_PEPPER = PEPPER;
  process.env.TRUST_PROXY = "true";
  process.env.CAPTACAO_PUBLIC_BASE_URL = "https://site.example/agendamento/{token}";
  setTransport(fakeTransport);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked());
  prismaMock.captacaoQuestionario.findUnique.mockResolvedValue(questionarioRow());
  prismaMock.captacaoCampanhaMeta.findMany.mockResolvedValue(metas);
  prismaMock.captacaoCampanhaSituacao.findMany.mockResolvedValue(situacoes);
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

describe("GET /agendas/:slug: campaignQuestions (whitelist)", () => {
  it("só metas/situações com `perguntar`: texto, tipo, obrigatoriedade e opções (id + rótulo); metas antes das situações", async () => {
    const body = await (await get("/agendas/doacao-sangue")).json();
    expect(body.campaignQuestions).toEqual({
      metas: [
        { id: 1, text: "Qual seu tipo sanguíneo?", type: "LISTA", required: true, options: [{ id: 10, label: "O-" }, { id: 11, label: "A+" }] },
        { id: 3, text: "É a sua primeira doação?", type: "SIM_NAO", required: false, options: [{ id: 30, label: "Sim" }, { id: 31, label: "Não" }] },
      ],
      situacoes: [{ id: 5, text: "Já doou plaquetas?" }],
    });
  });

  it("NÃO vaza alvo numérico, prioritária, nome interno nem pergunta oculta no JSON público", async () => {
    const raw = JSON.stringify(await (await get("/agendas/doacao-sangue")).json());
    for (const leak of ["prioritaria", "4321", "777", "99887", "META INTERNA OCULTA", "SITUAÇÃO OCULTA", "pergunta oculta", "Tipo sanguíneo", "Plaquetas em estoque", "campanhaId", "perguntar"]) {
      expect(raw, leak).not.toContain(leak);
    }
    expect(raw).not.toMatch(/"meta":/);
  });

  it("sem pergunta exibida: null; agenda avulsa: null e sem ir ao banco das metas", async () => {
    prismaMock.captacaoCampanhaMeta.findMany.mockResolvedValue(metas.map((m) => ({ ...m, perguntar: false })));
    prismaMock.captacaoCampanhaSituacao.findMany.mockResolvedValue([]);
    expect((await (await get("/agendas/doacao-sangue")).json()).campaignQuestions).toBeNull();
    prismaMock.captacaoCampanhaMeta.findMany.mockClear();
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow());
    expect((await (await get("/agendas/doacao-sangue")).json()).campaignQuestions).toBeNull();
    expect(prismaMock.captacaoCampanhaMeta.findMany).not.toHaveBeenCalled();
  });
});

describe("POST /agendas/:slug/agendamentos com campaignAnswers", () => {
  it("grava uma linha por opção escolhida (meta + opção) e por situação marcada, junto do agendamento", async () => {
    const res = await book(appointmentBody({ campaignAnswers: answers }));
    expect(res.status).toBe(201);
    const data = prismaMock.captacaoAgendamento.create.mock.calls[0][0].data;
    expect(data.metaRespostas.create).toEqual([
      { metaId: 1, metaOpcaoId: 10 },
      { metaId: 3, metaOpcaoId: 30 },
      { situacaoId: 5 },
    ]);
    // a resposta do POST não devolve as respostas de meta
    expect(JSON.stringify(await res.json())).not.toMatch(/metaRespostas|campaignAnswers/);
  });

  it("situação respondida 'Não' não grava linha; meta opcional pode ficar em branco", async () => {
    const res = await book(appointmentBody({ campaignAnswers: { metas: { "1": 11 }, situacoes: { "5": false } } }));
    expect(res.status).toBe(201);
    expect(prismaMock.captacaoAgendamento.create.mock.calls[0][0].data.metaRespostas.create).toEqual([{ metaId: 1, metaOpcaoId: 11 }]);
  });

  it("meta obrigatória sem resposta => 400 por campo e nada gravado", async () => {
    const res = await book(appointmentBody());
    expect(res.status).toBe(400);
    expect((await res.json()).fields).toEqual({ campaign_meta_1: "Resposta obrigatória" });
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
  });

  it("opção de outra meta, meta/situação oculta ou inexistente, valor de tipo errado => 400 sem pista do que existe", async () => {
    const cases: unknown[] = [
      { metas: { "1": 30 } },
      { metas: { "1": 10, "2": 20 } },
      { metas: { "1": 10 }, situacoes: { "6": true } },
      { metas: { "1": 10 }, situacoes: { "999": true } },
      { metas: { "1": "10" } },
      { metas: { "1": 10 }, situacoes: { "5": "sim" } },
      { metas: { abc: 10 } },
    ];
    for (const campaignAnswers of cases) {
      expect((await book(appointmentBody({ campaignAnswers }))).status, JSON.stringify(campaignAnswers)).toBe(400);
    }
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
  });

  it("agenda avulsa (sem campanha): qualquer resposta de meta é recusada; sem o campo, segue normal", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow());
    expect((await book(appointmentBody({ campaignAnswers: answers }))).status).toBe(400);
    expect((await book()).status).toBe(201);
    expect(prismaMock.captacaoAgendamento.create.mock.calls[0][0].data.metaRespostas.create).toEqual([]);
  });

  it("metas mudaram entre a validação e o lock (replace-all do admin): 409 AGENDA_CHANGED, nada gravado", async () => {
    prismaMock.captacaoCampanhaMeta.findMany.mockResolvedValueOnce(metas).mockResolvedValue(metas.map((m) => (m.id === 1 ? { ...m, opcoes: [m.opcoes[1]] } : m)));
    const res = await book(appointmentBody({ campaignAnswers: answers }));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("AGENDA_CHANGED");
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
  });

  it("limite de respostas por pedido (mais que 10 metas) => 400 no schema", async () => {
    const many = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [String(i + 1), 10]));
    expect((await book(appointmentBody({ campaignAnswers: { metas: many } }))).status).toBe(400);
  });
});

describe("limpeza das respostas de meta (LGPD)", () => {
  const token = generateToken();
  const row = (over: Record<string, unknown> = {}) => ({
    id: 5,
    agendaId: 1,
    status: "AGENDADO",
    slotStart: new Date(SLOT),
    slotDate: new Date("2026-11-03T00:00:00Z"),
    donorName: "Maria",
    donorEmail: "maria@example.com",
    anonymizedAt: null,
    agenda: { slug: "doacao-sangue", name: "Doação de sangue", timezone: "America/Sao_Paulo", instructions: null },
    ...over,
  });

  it("cancelamento pelo titular apaga as respostas de meta junto das do questionário", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValueOnce(row()).mockResolvedValueOnce(row({ status: "CANCELADO" }));
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValue({ count: 1 });
    expect((await request("POST", `/agendamentos/${token}/cancelar`, {})).status).toBe(200);
    expect(prismaMock.captacaoAgendamentoMeta.deleteMany).toHaveBeenCalledWith({ where: { agendamentoId: { in: [5] } } });
  });

  it("exclusão pelo titular apaga as respostas de meta (mesmo após o comparecimento)", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValueOnce(row({ status: "COMPARECEU", slotStart: new Date("2026-11-01T12:00:00Z") }));
    prismaMock.$queryRaw.mockResolvedValue([{ id: 5 }]);
    expect((await request("POST", `/agendamentos/${token}/excluir`, {})).status).toBe(200);
    expect(prismaMock.captacaoAgendamentoMeta.deleteMany).toHaveBeenCalledWith({ where: { agendamentoId: { in: [5] } } });
  });

  it("anonimização a pedido do titular/pendente EXPIRADO (keepAggregate false): descarta as respostas SEM somar ao agregado", async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ id: 5 }]);
    await anonymizeInTx(prismaMock, [5], NOW, { keepAggregate: false });
    expect(prismaMock.captacaoResposta.deleteMany).toHaveBeenCalledWith({ where: { agendamentoId: { in: [5] } } });
    expect(prismaMock.captacaoAgendamentoMeta.deleteMany).toHaveBeenCalledWith({ where: { agendamentoId: { in: [5] } } });
    expect(prismaMock.$executeRaw.mock.calls.filter((c: any) => String(c[0]).includes("captacao_campanha_meta_contagem"))).toEqual([]);
  });

  it("retenção automática (keepAggregate true): soma COMPARECEU no contador (DELETE ... RETURNING + UPSERT atômico) e só então apaga o resto", async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ id: 5 }]);
    await anonymizeInTx(prismaMock, [5], NOW, { keepAggregate: true });
    const agg = prismaMock.$executeRaw.mock.calls.map((c: any) => String(Array.from(c[0]).join("?"))).find((q: string) => q.includes("captacao_campanha_meta_contagem"))!;
    expect(agg).toMatch(/DELETE FROM "captacao_agendamento_metas"/);
    expect(agg).toMatch(/"status" = 'COMPARECEU'/);
    expect(agg).toMatch(/RETURNING g\."campanha_id"/);
    expect(agg).toMatch(/ON CONFLICT \("campanha_id", "meta_opcao_id"\) WHERE "meta_opcao_id" IS NOT NULL DO UPDATE SET "qtd" = c\."qtd" \+ EXCLUDED\."qtd"/);
    expect(agg).toMatch(/ON CONFLICT \("campanha_id", "situacao_id"\) WHERE "situacao_id" IS NOT NULL DO UPDATE SET "qtd" = c\."qtd" \+ EXCLUDED\."qtd"/);
    // sobra (outros status) é apagada sem somar: nenhum vínculo agendamento <-> resposta remanescente
    expect(prismaMock.captacaoAgendamentoMeta.deleteMany).toHaveBeenCalledWith({ where: { agendamentoId: { in: [5] } } });
    expect(prismaMock.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.captacaoAgendamentoMeta.deleteMany.mock.invocationCallOrder[0]);
  });
});

describe("consentimento de saúde quando há pergunta de campanha (LGPD)", () => {
  const sha = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");
  const noQuestionnaire = () => prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ campanhaId: 1, campanha, publishedQuestionnaireId: null }));
  const onlyOptional = () => prismaMock.captacaoCampanhaMeta.findMany.mockResolvedValue(metas.map((m) => ({ ...m, obrigatoria: false })));

  it("GET: pergunta de campanha SEM questionário já exige healthConsent e traz o texto de saúde vigente", async () => {
    noQuestionnaire();
    const body = await (await get("/agendas/doacao-sangue")).json();
    expect(body).toMatchObject({ requiresHealthConsent: true, healthConsentText: HEALTH_CONSENT_TEXT, questionario: null });
    expect(body.campaignQuestions).not.toBeNull();
  });

  it("GET: sem questionário e sem pergunta: não exige e o texto sai nulo; com questionário segue exigindo", async () => {
    noQuestionnaire();
    prismaMock.captacaoCampanhaMeta.findMany.mockResolvedValue(metas.map((m) => ({ ...m, perguntar: false })));
    prismaMock.captacaoCampanhaSituacao.findMany.mockResolvedValue([]);
    expect(await (await get("/agendas/doacao-sangue")).json()).toMatchObject({ requiresHealthConsent: false, healthConsentText: null, campaignQuestions: null });
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked());
    expect(await (await get("/agendas/doacao-sangue")).json()).toMatchObject({ requiresHealthConsent: true, healthConsentText: HEALTH_CONSENT_TEXT });
  });

  it("GET fail-closed: texto de saúde removido do global => a pergunta de campanha NÃO é servida (nem exige consentimento sem texto)", async () => {
    noQuestionnaire();
    setGlobalConsent(prismaMock, { PRIVACY: PRIVACY_NOTICE });
    expect(await (await get("/agendas/doacao-sangue")).json()).toMatchObject({ requiresHealthConsent: false, healthConsentText: null, campaignQuestions: null });
  });

  it("POST sem questionário, COM pergunta de campanha e sem healthConsent => 400 por campo, nada gravado", async () => {
    noQuestionnaire();
    onlyOptional();
    const { healthConsent: _h, ...noConsent } = appointmentBody({ answers: {}, campaignAnswers: { metas: { "1": 10 } } });
    const res = await book(noConsent);
    expect(res.status).toBe(400);
    expect((await res.json()).fields).toEqual({ healthConsent: expect.stringContaining("dados de saúde") });
    const refused = await book({ ...noConsent, healthConsent: false });
    expect(refused.status).toBe(400);
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
  });

  it("POST com healthConsent: grava a PROVA (healthConsentAt + sha256 da versão vigente) mesmo sem questionário", async () => {
    noQuestionnaire();
    onlyOptional();
    const res = await book(appointmentBody({ answers: {}, campaignAnswers: { metas: { "1": 10 } } }));
    expect(res.status).toBe(201);
    const data = prismaMock.captacaoAgendamento.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ questionarioId: null, healthConsentAt: NOW, healthConsentSha256: sha(HEALTH_CONSENT_TEXT) });
  });

  it("pergunta opcional pode ficar em branco ('Prefiro não informar'), mas o consentimento de saúde continua exigido", async () => {
    noQuestionnaire();
    onlyOptional();
    expect((await book(appointmentBody({ answers: {} }))).status).toBe(201);
    const { healthConsent: _h, ...noConsent } = appointmentBody({ answers: {} });
    expect((await book(noConsent)).status).toBe(400);
  });

  it("sem questionário e sem pergunta servida: healthConsent é opcional e NENHUMA prova é gravada", async () => {
    noQuestionnaire();
    prismaMock.captacaoCampanhaMeta.findMany.mockResolvedValue([]);
    prismaMock.captacaoCampanhaSituacao.findMany.mockResolvedValue([]);
    const { healthConsent: _h, ...noConsent } = appointmentBody({ answers: {} });
    expect((await book(noConsent)).status).toBe(201);
    expect(prismaMock.captacaoAgendamento.create.mock.calls[0][0].data).toMatchObject({ healthConsentAt: null, healthConsentSha256: null });
  });

  it("pergunta ligada entre a validação e o lock (sem healthConsent no corpo): 409 AGENDA_CHANGED, nada gravado", async () => {
    noQuestionnaire();
    onlyOptional();
    prismaMock.captacaoCampanhaMeta.findMany.mockResolvedValueOnce([]).mockResolvedValue(metas.map((m) => ({ ...m, obrigatoria: false })));
    prismaMock.captacaoCampanhaSituacao.findMany.mockResolvedValueOnce([]).mockResolvedValue(situacoes);
    const { healthConsent: _h, ...noConsent } = appointmentBody({ answers: {} });
    const res = await book(noConsent);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("AGENDA_CHANGED");
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
  });
});
