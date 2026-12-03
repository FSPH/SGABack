import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { createPrismaMock, setGlobalConsent } from "../../../../test/prismaMock.ts";
import { NOW, PRIVACY_NOTICE, campanhaRow, tipoAcaoRow } from "../../../../test/captacaoFixtures.ts";
import { createHash } from "node:crypto";

// Metas personalizadas e situações prioritárias na gestão da campanha (rotas + service + domínio).
// Auth simulada aqui; o RBAC real está em captacaoCampanhaAdmin.rbac.test.ts.
let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));
vi.mock("../../../../platform/auth/authMiddleware.ts", () => ({
  default: async (c: any, next: any) => {
    c.set("user", { id: 42 });
    await next();
  },
}));
vi.mock("../../../../platform/auth/requireAdmin.ts", () => ({ default: async (_c: any, next: any) => next() }));
vi.mock("../captacaoAuth.ts", () => ({
  requireCaptacao: async (_c: any, next: any) => next(),
  requireCaptacaoByLevel: () => async (c: any, next: any) => {
    c.set("captacaoLevel", "gestao");
    await next();
  },
}));
vi.mock("../../infra/emailWorker.ts", () => ({ notifyEmailQueued: vi.fn() }));

const captacaoAdmin = (await import("./captacaoAdmin.ts")).default;
const { errorHandler } = await import("../../../../platform/http/errorHandler.ts");

const BASE = "/api/admin/captacao";
function call(method: string, path: string, body?: unknown) {
  const a = new Hono();
  a.route(BASE, captacaoAdmin);
  a.onError(errorHandler);
  return a.request(`${BASE}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const validCampaign = {
  name: "Novembro Vermelho",
  slug: "novembro-vermelho",
  campaignCode: "nv-2026",
  actionTypeId: 2,
  startsOn: "2026-11-01",
  endsOn: "2026-11-30",
  unitId: 1,
  serviceId: 2,
  locationType: "UNIDADE_FIXA",
  goalDonors: 100,
};
const goals = {
  metas: [
    {
      nome: "Tipo sanguíneo",
      tipoResposta: "LISTA",
      perguntar: true,
      perguntaTexto: "Qual seu tipo sanguíneo?",
      obrigatoria: true,
      opcoes: [{ nome: "O-", meta: 50, prioritaria: true }, { nome: "A+" }],
    },
    { nome: "Primeira doação", tipoResposta: "SIM_NAO" },
  ],
  situacoes: [{ nome: "Estoque crítico de plaquetas", meta: 20, perguntar: true, perguntaTexto: "Já doou plaquetas?" }],
};

const auditRows = () => prismaMock.captacaoAuditLog.createMany.mock.calls.flatMap((c: any) => c[0].data);
const metaRow = (over: Record<string, unknown> = {}) => ({
  id: 1,
  campanhaId: 1,
  nome: "Tipo sanguíneo",
  tipoResposta: "LISTA",
  perguntar: false,
  perguntaTexto: null,
  obrigatoria: false,
  ordem: 0,
  opcoes: [
    { id: 10, metaId: 1, nome: "O-", meta: 50, prioritaria: true, ordem: 0 },
    { id: 11, metaId: 1, nome: "A+", meta: null, prioritaria: false, ordem: 1 },
  ],
  ...over,
});
const situacaoRow = (over: Record<string, unknown> = {}) => ({ id: 5, campanhaId: 1, nome: "Gestante", meta: 10, perguntar: false, perguntaTexto: null, ordem: 0, ...over });

let rollbacks = 0;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  prismaMock = createPrismaMock();
  rollbacks = 0;
  prismaMock.$transaction.mockImplementation(async (cb: any) => {
    try {
      return await cb(prismaMock);
    } catch (err) {
      rollbacks += 1;
      throw err;
    }
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  prismaMock.unit.findUnique.mockResolvedValue({ id: 1, isActive: true });
  prismaMock.service.findUnique.mockResolvedValue({ id: 2, unitId: 1, isActive: true });
  prismaMock.$queryRaw.mockResolvedValue([{ id: 1 }]);
  prismaMock.captacaoTipoAcao.findUnique.mockResolvedValue(tipoAcaoRow());
  prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow());
  prismaMock.captacaoCampanha.findMany.mockResolvedValue([]);
  prismaMock.captacaoCampanha.create.mockImplementation(async ({ data }: any) => ({ ...campanhaRow(), id: 7, ...data }));
  prismaMock.captacaoCampanha.update.mockImplementation(async ({ data }: any) => ({ ...campanhaRow(), ...data }));
  prismaMock.captacaoAgenda.findMany.mockResolvedValue([]);
  prismaMock.captacaoAgenda.count.mockResolvedValue(0);
  prismaMock.captacaoAgendamento.groupBy.mockResolvedValue([]);
  prismaMock.captacaoAgendamento.count.mockResolvedValue(0);
  let seq = 100;
  prismaMock.captacaoCampanhaMeta.create.mockImplementation(async () => ({ id: ++seq }));
  prismaMock.captacaoCampanhaSituacao.create.mockImplementation(async () => ({ id: ++seq }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("POST /campanhas com customGoals", () => {
  it("cria metas, opções (SIM_NAO ganha Sim/Não) e situações na MESMA transação e audita só ids/contagens", async () => {
    const res = await call("POST", "/campanhas", { ...validCampaign, customGoals: goals });
    expect(res.status).toBe(201);
    const metas = prismaMock.captacaoCampanhaMeta.create.mock.calls.map((c: any) => c[0].data);
    expect(metas).toEqual([
      { campanhaId: 7, nome: "Tipo sanguíneo", tipoResposta: "LISTA", perguntar: true, perguntaTexto: "Qual seu tipo sanguíneo?", obrigatoria: true, ordem: 0 },
      { campanhaId: 7, nome: "Primeira doação", tipoResposta: "SIM_NAO", perguntar: false, perguntaTexto: null, obrigatoria: false, ordem: 1 },
    ]);
    expect(prismaMock.captacaoCampanhaMetaOpcao.create.mock.calls.map((c: any) => c[0].data)).toEqual([
      { metaId: 101, nome: "O-", meta: 50, prioritaria: true, ordem: 0 },
      { metaId: 101, nome: "A+", meta: null, prioritaria: false, ordem: 1 },
      { metaId: 102, nome: "Sim", meta: null, prioritaria: false, ordem: 0 },
      { metaId: 102, nome: "Não", meta: null, prioritaria: false, ordem: 1 },
    ]);
    expect(prismaMock.captacaoCampanhaSituacao.create.mock.calls[0][0].data).toEqual({
      campanhaId: 7,
      nome: "Estoque crítico de plaquetas",
      meta: 20,
      perguntar: true,
      perguntaTexto: "Já doou plaquetas?",
      ordem: 0,
    });
    // customGoals nunca vai para as colunas da campanha
    expect(prismaMock.captacaoCampanha.create.mock.calls[0][0].data).not.toHaveProperty("customGoals");
    const goalsAudit = auditRows().find((a: any) => a.action === "UPDATE_CAMPAIGN_GOALS");
    expect(goalsAudit).toMatchObject({
      userId: 42,
      details: {
        campaignId: 7,
        metasCreated: [101, 102],
        metasUpdated: [],
        metasRemoved: [],
        situacoesCreated: [103],
        opcoes: { created: 4, updated: 0, removed: 0 },
      },
    });
    // LGPD/minimização: nada de nome nem texto de pergunta na trilha
    expect(JSON.stringify(auditRows())).not.toMatch(/Tipo sanguíneo|plaquetas|Qual seu/);
  });

  it("sem customGoals: nenhuma meta é gravada nem auditada (compat)", async () => {
    expect((await call("POST", "/campanhas", validCampaign)).status).toBe(201);
    expect(prismaMock.captacaoCampanhaMeta.create).not.toHaveBeenCalled();
    expect(auditRows().map((a: any) => a.action)).toEqual(["CREATE_CAMPAIGN"]);
  });

  it("customGoals inválido => 400 por campo e a campanha não é criada", async () => {
    const res = await call("POST", "/campanhas", {
      ...validCampaign,
      customGoals: { metas: [{ nome: "Primeira vez", tipoResposta: "SIM_NAO", opcoes: [{ nome: "Sim" }, { nome: "Talvez" }] }], situacoes: [] },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).fields).toHaveProperty(["customGoals.metas.0.opcoes"]);
    expect(prismaMock.captacaoCampanha.create).not.toHaveBeenCalled();
  });

  it("id de meta no create não existe: 400 e rollback (a campanha criada some junto)", async () => {
    const res = await call("POST", "/campanhas", { ...validCampaign, customGoals: { metas: [{ id: 3, nome: "X", tipoResposta: "LISTA", opcoes: [{ nome: "A" }] }], situacoes: [] } });
    expect(res.status).toBe(400);
    expect((await res.json()).fields).toEqual({ "customGoals.metas.0.id": "Meta não encontrada" });
    expect(rollbacks).toBe(1);
    expect(prismaMock.captacaoCampanhaMeta.create).not.toHaveBeenCalled();
  });
});

describe("GET /campanhas/:id: goals e goalsProgress", () => {
  it("devolve metas/situações com ids, ordem, alvo e prioritária + realizado (só COMPARECEU, agregado)", async () => {
    prismaMock.captacaoCampanhaMeta.findMany.mockResolvedValue([metaRow()]);
    prismaMock.captacaoCampanhaSituacao.findMany.mockResolvedValue([situacaoRow()]);
    prismaMock.captacaoAgendamento.groupBy.mockResolvedValue([{ agendaId: 3, status: "COMPARECEU", _count: { _all: 20 } }]);
    prismaMock.captacaoAgenda.findMany.mockResolvedValue([{ id: 3, campanhaId: 1 }]);
    prismaMock.captacaoAgendamentoMeta.groupBy.mockResolvedValue([
      { metaOpcaoId: 10, situacaoId: null, _count: { _all: 25 } },
      { metaOpcaoId: 11, situacaoId: null, _count: { _all: 5 } },
      { metaOpcaoId: null, situacaoId: 5, _count: { _all: 4 } },
    ]);
    // contadores agregados dos agendamentos já anonimizados somam às linhas vivas
    prismaMock.captacaoCampanhaMetaContagem.findMany.mockResolvedValue([
      { metaOpcaoId: 11, situacaoId: null, qtd: 2 },
      { metaOpcaoId: null, situacaoId: 5, qtd: 3 },
    ]);
    const body = await (await call("GET", "/campanhas/1")).json();
    expect(body.goals.metas[0]).toMatchObject({ id: 1, nome: "Tipo sanguíneo", tipoResposta: "LISTA", ordem: 0 });
    expect(body.goals.metas[0].opcoes[0]).toEqual({ id: 10, nome: "O-", meta: 50, prioritaria: true, ordem: 0 });
    expect(body.goals.situacoes[0]).toMatchObject({ id: 5, nome: "Gestante", meta: 10 });
    expect(body.goalsProgress.metas[0].opcoes).toEqual([
      { id: 10, nome: "O-", realizado: 25, meta: 50, pct: 50, prioritaria: true, suppressed: false },
      { id: 11, nome: "A+", realizado: 7, meta: null, pct: null, prioritaria: false, suppressed: false },
    ]);
    expect(body.goalsProgress.metas[0]).toMatchObject({ semMeta: { opcoes: 1, realizado: 7, suppressed: false }, semResposta: 0 });
    expect(body.goalsProgress.situacoes).toEqual([{ id: 5, nome: "Gestante", realizado: 7, meta: 10, pct: 70, suppressed: false }]);
    // o agregado só filtra COMPARECEU (não anonimizados) das agendas DA campanha e agrupa: nenhum dado pessoal é lido
    const q = prismaMock.captacaoAgendamentoMeta.groupBy.mock.calls[0][0];
    expect(q.where).toEqual({ agendamento: { status: "COMPARECEU", anonymizedAt: null, agenda: { campanhaId: 1 } } });
    expect(q.by).toEqual(["metaOpcaoId", "situacaoId"]);
    expect(prismaMock.captacaoCampanhaMetaContagem.findMany.mock.calls[0][0]).toEqual({ where: { campanhaId: 1 }, select: { metaOpcaoId: true, situacaoId: true, qtd: true } });
    expect(JSON.stringify([body.goals, body.goalsProgress])).not.toMatch(/donor|cpf|email|name/i);
  });

  it("k-anonimato no DTO: célula de 1 a 4 vem suprimida (realizado null, suppressed true); com menos de 5 comparecidos tudo é suprimido", async () => {
    prismaMock.captacaoCampanhaMeta.findMany.mockResolvedValue([metaRow()]);
    prismaMock.captacaoCampanhaSituacao.findMany.mockResolvedValue([situacaoRow()]);
    prismaMock.captacaoAgenda.findMany.mockResolvedValue([{ id: 3, campanhaId: 1 }]);
    prismaMock.captacaoAgendamento.groupBy.mockResolvedValue([{ agendaId: 3, status: "COMPARECEU", _count: { _all: 20 } }]);
    prismaMock.captacaoAgendamentoMeta.groupBy.mockResolvedValue([
      { metaOpcaoId: 10, situacaoId: null, _count: { _all: 16 } },
      { metaOpcaoId: 11, situacaoId: null, _count: { _all: 3 } },
      { metaOpcaoId: null, situacaoId: 5, _count: { _all: 2 } },
    ]);
    let body = await (await call("GET", "/campanhas/1")).json();
    expect(body.goalsProgress.metas[0].opcoes).toEqual([
      expect.objectContaining({ id: 10, realizado: 16, suppressed: false }),
      expect.objectContaining({ id: 11, realizado: null, pct: null, suppressed: true }),
    ]);
    expect(body.goalsProgress.situacoes).toEqual([expect.objectContaining({ id: 5, realizado: null, pct: null, suppressed: true })]);
    // o número suprimido não aparece em lugar nenhum do JSON de progresso
    expect(JSON.stringify(body.goalsProgress)).not.toMatch(/"realizado":(2|3)\b/);

    prismaMock.captacaoAgendamento.groupBy.mockResolvedValue([{ agendaId: 3, status: "COMPARECEU", _count: { _all: 4 } }]);
    body = await (await call("GET", "/campanhas/1")).json();
    expect(body.goalsProgress.metas[0].opcoes.every((o: any) => o.suppressed && o.realizado === null)).toBe(true);
    expect(body.goalsProgress.situacoes.every((o: any) => o.suppressed && o.realizado === null)).toBe(true);
    expect(body.goalsProgress.metas[0].semResposta).toBeNull();
  });

  it("campanha sem metas: goals e progresso vazios", async () => {
    const body = await (await call("GET", "/campanhas/1")).json();
    expect(body.goals).toEqual({ metas: [], situacoes: [] });
    expect(body.goalsProgress).toEqual({ metas: [], situacoes: [] });
  });

  it("colunas legadas seguem no DTO (compat)", async () => {
    const body = await (await call("GET", "/campanhas/1")).json();
    expect(body).toHaveProperty("priorityBloodTypes");
    expect(body).toHaveProperty("goalByBloodType");
  });
});

describe("PUT /campanhas/:id com customGoals (replace-all por id)", () => {
  const current = () => {
    prismaMock.captacaoCampanhaMeta.findMany.mockResolvedValue([metaRow()]);
    prismaMock.captacaoCampanhaSituacao.findMany.mockResolvedValue([situacaoRow()]);
  };

  it("atualiza por id, cria sem id e remove o que não veio; só customGoals não altera colunas da campanha", async () => {
    current();
    const res = await call("PUT", "/campanhas/1", {
      customGoals: {
        metas: [{ id: 1, nome: "Tipo", tipoResposta: "LISTA", opcoes: [{ id: 11, nome: "A+", meta: 30 }, { nome: "B+" }] }],
        situacoes: [{ nome: "Nova" }],
      },
    });
    expect(res.status).toBe(200);
    expect(prismaMock.captacaoCampanhaMetaOpcao.deleteMany.mock.calls[0][0]).toEqual({ where: { id: { in: [10] } } });
    expect(prismaMock.captacaoCampanhaSituacao.deleteMany.mock.calls[0][0]).toEqual({ where: { id: { in: [5] }, campanhaId: 1 } });
    expect(prismaMock.captacaoCampanhaMeta.update.mock.calls[0][0]).toMatchObject({ where: { id: 1 }, data: { nome: "Tipo", ordem: 0 } });
    expect(prismaMock.captacaoCampanhaMetaOpcao.update.mock.calls[0][0]).toEqual({ where: { id: 11 }, data: { nome: "A+", meta: 30, prioritaria: false, ordem: 0 } });
    expect(prismaMock.captacaoCampanhaMetaOpcao.create.mock.calls[0][0].data).toEqual({ metaId: 1, nome: "B+", meta: null, prioritaria: false, ordem: 1 });
    expect(prismaMock.captacaoCampanhaSituacao.create).toHaveBeenCalledTimes(1);
    expect(prismaMock.captacaoCampanha.update.mock.calls[0][0].data).toEqual({});
    expect(auditRows().map((a: any) => [a.action, a.details])).toEqual([
      ["UPDATE_CAMPAIGN", { campaignId: 1, fields: ["customGoals"] }],
      ["UPDATE_CAMPAIGN_GOALS", expect.objectContaining({ campaignId: 1, metasUpdated: [1], situacoesRemoved: [5], situacoesCreated: [101], opcoes: { created: 1, updated: 1, removed: 1 } })],
    ]);
  });

  it("remover opção/situação com respostas registradas => 409 CUSTOM_GOALS_IN_USE (ids), nada gravado, rollback", async () => {
    current();
    prismaMock.captacaoAgendamentoMeta.findMany.mockImplementation(async ({ where }: any) =>
      where.metaOpcaoId ? [{ metaOpcaoId: 10 }] : where.situacaoId ? [{ situacaoId: 5 }] : [],
    );
    const res = await call("PUT", "/campanhas/1", { customGoals: { metas: [{ id: 1, nome: "Tipo", tipoResposta: "LISTA", opcoes: [{ id: 11, nome: "A+" }] }], situacoes: [] } });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ code: "CUSTOM_GOALS_IN_USE", metaOpcaoIds: [10], situacaoIds: [5], metaIds: [] });
    expect(rollbacks).toBe(1);
    for (const m of ["captacaoCampanhaMeta", "captacaoCampanhaMetaOpcao", "captacaoCampanhaSituacao"]) {
      expect(prismaMock[m].deleteMany).not.toHaveBeenCalled();
      expect(prismaMock[m].update).not.toHaveBeenCalled();
      expect(prismaMock[m].create).not.toHaveBeenCalled();
    }
    expect(auditRows().some((a: any) => a.action === "UPDATE_CAMPAIGN_GOALS")).toBe(false);
  });

  it("remover a meta inteira conta as respostas das opções dela; trocar o tipo de meta respondida também é 409", async () => {
    current();
    prismaMock.captacaoAgendamentoMeta.findMany.mockImplementation(async ({ where }: any) => (where.metaOpcaoId ? [{ metaOpcaoId: 11 }] : []));
    expect((await call("PUT", "/campanhas/1", { customGoals: { metas: [], situacoes: [{ id: 5, nome: "Gestante" }] } })).status).toBe(409);
    prismaMock.captacaoAgendamentoMeta.findMany.mockImplementation(async ({ where }: any) => (where.metaId ? [{ metaId: 1 }] : []));
    const res = await call("PUT", "/campanhas/1", { customGoals: { metas: [{ id: 1, nome: "Tipo", tipoResposta: "SIM_NAO" }], situacoes: [{ id: 5, nome: "Gestante" }] } });
    expect(res.status).toBe(409);
    expect((await res.json()).metaIds).toEqual([1]);
  });

  it("renomear, mudar alvo/prioridade e parar de perguntar com respostas existentes é permitido (nada removido)", async () => {
    current();
    prismaMock.captacaoAgendamentoMeta.findMany.mockResolvedValue([{ metaOpcaoId: 10 }]); // não deve nem ser consultado
    const res = await call("PUT", "/campanhas/1", {
      customGoals: {
        metas: [{ id: 1, nome: "Tipo (renomeado)", tipoResposta: "LISTA", perguntar: false, opcoes: [{ id: 10, nome: "O negativo", meta: 99, prioritaria: false }, { id: 11, nome: "A+" }] }],
        situacoes: [{ id: 5, nome: "Gestante", meta: 3 }],
      },
    });
    expect(res.status).toBe(200);
    expect(prismaMock.captacaoAgendamentoMeta.findMany).not.toHaveBeenCalled();
    expect(prismaMock.captacaoCampanhaMetaOpcao.deleteMany).not.toHaveBeenCalled();
  });

  it("id de meta/opção/situação de OUTRA campanha => 400 por campo (IDOR), nada gravado", async () => {
    current();
    const res = await call("PUT", "/campanhas/1", {
      customGoals: { metas: [{ id: 99, nome: "Alheia", tipoResposta: "LISTA", opcoes: [{ nome: "A" }] }], situacoes: [{ id: 123, nome: "S" }] },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).fields).toEqual({ "customGoals.metas.0.id": "Meta não encontrada", "customGoals.situacoes.0.id": "Situação não encontrada" });
    expect(prismaMock.captacaoCampanhaMeta.update).not.toHaveBeenCalled();
    expect(prismaMock.captacaoCampanhaMeta.deleteMany).not.toHaveBeenCalled();
  });

  it("troca de nomes de opção na mesma chamada bate no UNIQUE do banco: 409 CUSTOM_GOALS_NAME_CONFLICT", async () => {
    current();
    prismaMock.captacaoCampanhaMetaOpcao.update.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "P2002" }));
    const res = await call("PUT", "/campanhas/1", {
      customGoals: { metas: [{ id: 1, nome: "Tipo", tipoResposta: "LISTA", opcoes: [{ id: 10, nome: "A+" }, { id: 11, nome: "O-" }] }], situacoes: [{ id: 5, nome: "Gestante" }] },
    });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("CUSTOM_GOALS_NAME_CONFLICT");
  });

  it("limpar tudo (listas vazias) remove metas e situações sem respostas", async () => {
    current();
    expect((await call("PUT", "/campanhas/1", { customGoals: { metas: [], situacoes: [] } })).status).toBe(200);
    expect(prismaMock.captacaoCampanhaMeta.deleteMany.mock.calls[0][0]).toEqual({ where: { id: { in: [1] }, campanhaId: 1 } });
    expect(prismaMock.captacaoCampanhaSituacao.deleteMany).toHaveBeenCalled();
  });

  it("corpo inválido (limite de metas, SIM_NAO com opção extra, lista parcial) => 400 sem tocar no banco", async () => {
    const eleven = Array.from({ length: 11 }, (_, i) => ({ nome: `M${i}`, tipoResposta: "LISTA", opcoes: [{ nome: "A" }] }));
    for (const customGoals of [{ metas: eleven, situacoes: [] }, { metas: [] }, { situacoes: [] }, { metas: [], situacoes: [], extra: 1 }]) {
      expect((await call("PUT", "/campanhas/1", { customGoals })).status).toBe(400);
    }
    expect(prismaMock.captacaoCampanha.update).not.toHaveBeenCalled();
  });
});

describe("DELETE /campanhas/:id com respostas de metas", () => {
  it("agenda desvinculada deixou respostas: 409 HAS_GOAL_ANSWERS (o histórico não é apagado em cascata)", async () => {
    prismaMock.captacaoAgendamentoMeta.findFirst.mockResolvedValue({ id: 1 });
    const res = await call("DELETE", "/campanhas/1");
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("HAS_GOAL_ANSWERS");
    expect(prismaMock.captacaoCampanha.delete).not.toHaveBeenCalled();
  });

  it("só contador agregado (agendamentos já anonimizados, sem linha viva): também 409 HAS_GOAL_ANSWERS", async () => {
    prismaMock.captacaoCampanhaMetaContagem.findFirst.mockResolvedValue({ id: 9 });
    const res = await call("DELETE", "/campanhas/1");
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("HAS_GOAL_ANSWERS");
    expect(prismaMock.captacaoCampanhaMetaContagem.findFirst.mock.calls[0][0].where).toEqual({ campanhaId: 1, qtd: { gt: 0 } });
    expect(prismaMock.captacaoCampanha.delete).not.toHaveBeenCalled();
  });

  it("sem respostas: exclui normalmente", async () => {
    prismaMock.captacaoCampanha.delete.mockResolvedValue({});
    expect((await call("DELETE", "/campanhas/1")).status).toBe(200);
  });
});

describe("contador agregado conta como 'com resposta' (histórico anonimizado não é apagado)", () => {
  const current = () => {
    prismaMock.captacaoCampanhaMeta.findMany.mockResolvedValue([metaRow()]);
    prismaMock.captacaoCampanhaSituacao.findMany.mockResolvedValue([situacaoRow()]);
  };

  it("remover opção/situação só com contador > 0 => 409 CUSTOM_GOALS_IN_USE; trocar o tipo da meta com contador também", async () => {
    current();
    prismaMock.captacaoCampanhaMetaContagem.findMany.mockImplementation(async ({ where }: any) => {
      expect(where.qtd).toEqual({ gt: 0 });
      if (where.metaOpcaoId) return [{ metaOpcaoId: 10 }];
      if (where.situacaoId) return [{ situacaoId: 5 }];
      if (where.opcao) return [{ opcao: { metaId: 1 } }];
      return [];
    });
    const res = await call("PUT", "/campanhas/1", { customGoals: { metas: [{ id: 1, nome: "Tipo", tipoResposta: "LISTA", opcoes: [{ id: 11, nome: "A+" }] }], situacoes: [] } });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "CUSTOM_GOALS_IN_USE", metaOpcaoIds: [10], situacaoIds: [5], metaIds: [] });
    expect(prismaMock.captacaoCampanhaMetaOpcao.deleteMany).not.toHaveBeenCalled();
    const typeChange = await call("PUT", "/campanhas/1", { customGoals: { metas: [{ id: 1, nome: "Tipo", tipoResposta: "SIM_NAO" }], situacoes: [{ id: 5, nome: "Gestante" }] } });
    expect(typeChange.status).toBe(409);
    expect((await typeChange.json()).metaIds).toEqual([1]);
  });

  it("contador zerado não bloqueia", async () => {
    current();
    prismaMock.captacaoCampanhaMetaContagem.findMany.mockResolvedValue([]);
    expect((await call("PUT", "/campanhas/1", { customGoals: { metas: [], situacoes: [] } })).status).toBe(200);
  });
});

describe("pergunta de campanha exige o consentimento global de saúde (LGPD)", () => {
  const sha = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");
  const noHealth = () => setGlobalConsent(prismaMock, { PRIVACY: PRIVACY_NOTICE });

  it("POST com perguntar=true e SEM texto de saúde vigente => 400 por campo (meta e situação), nada gravado, rollback", async () => {
    noHealth();
    const res = await call("POST", "/campanhas", { ...validCampaign, customGoals: goals });
    expect(res.status).toBe(400);
    expect((await res.json()).fields).toEqual({
      "customGoals.metas.0.perguntar": expect.stringContaining("consentimento de dados de saúde"),
      "customGoals.situacoes.0.perguntar": expect.stringContaining("consentimento de dados de saúde"),
    });
    expect(prismaMock.captacaoCampanhaMeta.create).not.toHaveBeenCalled();
    expect(rollbacks).toBe(1);
  });

  it("PUT com perguntar=true e global VAZIO => 400; ordem de lock head -> campanha", async () => {
    setGlobalConsent(prismaMock, null);
    prismaMock.captacaoCampanhaMeta.findMany.mockResolvedValue([]);
    const res = await call("PUT", "/campanhas/1", { customGoals: { metas: [], situacoes: [{ nome: "S", perguntar: true, perguntaTexto: "Já doou?" }] } });
    expect(res.status).toBe(400);
    expect((await res.json()).fields).toEqual({ "customGoals.situacoes.0.perguntar": expect.any(String) });
    expect(prismaMock.captacaoCampanhaSituacao.create).not.toHaveBeenCalled();
    expect(prismaMock.lockLog.indexOf("head:SHARE")).toBeGreaterThanOrEqual(0);
    expect(prismaMock.lockLog.indexOf("head:SHARE")).toBeLessThan(prismaMock.lockLog.indexOf("campanha:UPDATE"));
  });

  it("perguntar=false (ou ausente) NÃO exige consentimento nem trava o head; com texto de saúde vigente o POST passa", async () => {
    noHealth();
    const quiet = { metas: [{ nome: "Tipo", tipoResposta: "LISTA", opcoes: [{ nome: "O-" }] }], situacoes: [{ nome: "Gestante" }] };
    expect((await call("POST", "/campanhas", { ...validCampaign, customGoals: quiet })).status).toBe(201);
    expect(prismaMock.lockLog).not.toContain("head:SHARE");
    setGlobalConsent(prismaMock, { PRIVACY: PRIVACY_NOTICE, HEALTH: "Texto de saúde vigente" });
    expect((await call("POST", "/campanhas", { ...validCampaign, customGoals: goals })).status).toBe(201);
    expect(prismaMock.lockLog).toContain("head:SHARE");
  });

  it("auditoria registra só o sha256 (hex) dos textos de pergunta alterados, de/para, nunca o texto", async () => {
    prismaMock.captacaoCampanhaMeta.findMany.mockResolvedValue([metaRow({ perguntar: true, perguntaTexto: "Qual seu tipo?" })]);
    prismaMock.captacaoCampanhaSituacao.findMany.mockResolvedValue([situacaoRow({ perguntar: true, perguntaTexto: "Gestante agora?" })]);
    const res = await call("PUT", "/campanhas/1", {
      customGoals: {
        metas: [{ id: 1, nome: "Tipo", tipoResposta: "LISTA", perguntar: true, perguntaTexto: "Qual é o seu tipo sanguíneo?", opcoes: [{ id: 10, nome: "O-" }, { id: 11, nome: "A+" }] }],
        // texto igual ao atual: não entra em questionChanges
        situacoes: [{ id: 5, nome: "Gestante", perguntar: true, perguntaTexto: "Gestante agora?" }, { nome: "Nova", perguntar: true, perguntaTexto: "Estudante?" }],
      },
    });
    expect(res.status).toBe(200);
    const goalsAudit = auditRows().find((a: any) => a.action === "UPDATE_CAMPAIGN_GOALS");
    expect(goalsAudit.details.questionChanges).toEqual([
      { target: "META", id: 1, fromSha256: sha("Qual seu tipo?"), toSha256: sha("Qual é o seu tipo sanguíneo?") },
      { target: "SITUACAO", id: null, fromSha256: null, toSha256: sha("Estudante?") },
    ]);
    expect(JSON.stringify(auditRows())).not.toMatch(/tipo sanguíneo\?|Estudante\?|Gestante agora/);
    for (const c of goalsAudit.details.questionChanges) for (const h of [c.fromSha256, c.toSha256]) if (h) expect(h).toMatch(/^[0-9a-f]{64}$/);
  });
});
