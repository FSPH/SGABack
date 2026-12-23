import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { createPrismaMock } from "../../../../test/prismaMock.ts";
import { NOW, agendaRow, campanhaRow, tipoAcaoRow } from "../../../../test/captacaoFixtures.ts";

// Admin das campanhas (rotas + service + domínio). Auth simulada aqui; RBAC real em captacaoCampanhaAdmin.rbac.test.ts.
let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));
vi.mock("../../../../platform/auth/authMiddleware.ts", async () => ({
  default: (await import("../../../../test/fakeAuth.ts")).fakeUserAuth(42, () => undefined),
}));
vi.mock("../../infra/emailWorker.ts", () => ({ notifyEmailQueued: vi.fn() }));

const captacaoAdmin = (await import("./captacaoAdmin.ts")).default;
const { errorHandler } = await import("../../../../platform/http/errorHandler.ts");
const { getCachedAvailability, setCachedAvailability } = await import("../../application/captacaoAvailabilityCache.ts");
const service = await import("../../application/captacaoCampanhaAdmin.ts");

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
const validAgenda = { slug: "mutirao-sede", name: "Mutirão sede", unitId: 1, serviceId: 2, slotCapacity: 2 };

const auditRows = () => prismaMock.captacaoAuditLog.createMany.mock.calls.flatMap((c: any) => c[0].data);
const lastCampaignUpdate = () => prismaMock.captacaoCampanha.update.mock.calls.at(-1)[0].data;
let rollbacks = 0;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  prismaMock = createPrismaMock();
  rollbacks = 0;
  // Emula o rollback: se o callback lança, a transação "desfaz" (aqui só contamos).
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
  prismaMock.captacaoCampanha.count.mockResolvedValue(0);
  prismaMock.captacaoCampanha.create.mockImplementation(async ({ data }: any) => ({ ...campanhaRow(), id: 7, ...data }));
  prismaMock.captacaoCampanha.update.mockImplementation(async ({ data }: any) => ({ ...campanhaRow(), ...data }));
  prismaMock.captacaoAgenda.findMany.mockResolvedValue([]);
  prismaMock.captacaoAgenda.count.mockResolvedValue(0);
  prismaMock.captacaoAgendamento.groupBy.mockResolvedValue([]);
  prismaMock.captacaoAgendamento.count.mockResolvedValue(0);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("POST /campanhas", () => {
  it("201: nasce DRAFT, grava createdBy e audita só o id; resposta com indicadores zerados", async () => {
    const res = await call("POST", "/campanhas", validCampaign);
    expect(res.status).toBe(201);
    const data = prismaMock.captacaoCampanha.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      status: "DRAFT",
      createdBy: 42,
      campaignCode: "NV-2026",
      slug: "novembro-vermelho",
      timezone: "America/Sao_Paulo",
      startsOn: new Date("2026-11-01T00:00:00Z"),
      endsOn: new Date("2026-11-30T00:00:00Z"),
      acceptsMinors: false,
      audienceKind: "ABERTO",
      priorityBloodTypes: [],
      materialUrls: [],
    });
    expect(auditRows()).toEqual([expect.objectContaining({ action: "CREATE_CAMPAIGN", userId: 42, agendaId: null, details: { campaignId: 7 } })]);
    const body = await res.json();
    expect(body).toMatchObject({ id: 7, status: "DRAFT", effectiveStatus: "DRAFT", startsOn: "2026-11-01", endsOn: "2026-11-30" });
    expect(body.indicators).toMatchObject({ totalAgendas: 0, scheduled: 0, attended: 0 });
    expect(body.agendas).toEqual([]);
  });

  it("requiredFields: sem o campo grava nada (null); com o campo grava o objeto; minAge=18 força birthDate REQUIRED", async () => {
    await call("POST", "/campanhas", validCampaign);
    expect(prismaMock.captacaoCampanha.create.mock.calls[0][0].data.requiredFields).toBeUndefined();
    await call("POST", "/campanhas", { ...validCampaign, slug: "b-2", campaignCode: "B-2", requiredFields: { cpf: "REQUIRED" } });
    expect(prismaMock.captacaoCampanha.create.mock.calls[1][0].data.requiredFields).toEqual({ cpf: "REQUIRED" });
    const res = await call("POST", "/campanhas", { ...validCampaign, slug: "b-3", campaignCode: "B-3", minAge: 18, requiredFields: { birthDate: "OPTIONAL", cpf: "OPTIONAL" } });
    expect(res.status).toBe(201);
    const data = prismaMock.captacaoCampanha.create.mock.calls[2][0].data;
    expect(data.requiredFields).toEqual({ birthDate: "REQUIRED", cpf: "OPTIONAL" });
    const body = await res.json();
    expect(body.requiredFields).toEqual({ birthDate: "REQUIRED", cpf: "OPTIONAL" });
    expect(body.agendaPrefill.requiredFields).toEqual({ birthDate: "REQUIRED", cpf: "OPTIONAL" });
  });

  it("requiredFields inválido (chave desconhecida ou modo fora do enum, ex.: OFF) => 400", async () => {
    expect((await call("POST", "/campanhas", { ...validCampaign, requiredFields: { email: "REQUIRED" } })).status).toBe(400);
    expect((await call("POST", "/campanhas", { ...validCampaign, requiredFields: { cpf: "OFF" } })).status).toBe(400);
    expect(prismaMock.captacaoCampanha.create).not.toHaveBeenCalled();
  });

  it("a auditoria não leva dado do corpo (nada de notas ou orçamento)", async () => {
    await call("POST", "/campanhas", { ...validCampaign, internalNotes: "segredo", budgetPlanned: 99 });
    const json = JSON.stringify(auditRows());
    expect(json).not.toMatch(/segredo|99/);
  });

  it("400 para status/campo desconhecido (strict) e para corpo inválido, sem gravar nada", async () => {
    for (const extra of [{ status: "ACTIVE" }, { campanhaId: 3 }, { foo: "x" }]) {
      const res = await call("POST", "/campanhas", { ...validCampaign, ...extra });
      expect(res.status).toBe(400);
    }
    const bad = await call("POST", "/campanhas", { ...validCampaign, goalDonors: 0, endsOn: "2026-10-01" });
    expect(bad.status).toBe(400);
    const body = await bad.json();
    expect(body.code).toBe("VALIDATION_ERROR");
    expect(body.fields.goalDonors).toBeTruthy();
    expect(body.fields.endsOn).toBeTruthy();
    expect(prismaMock.captacaoCampanha.create).not.toHaveBeenCalled();
    expect(auditRows()).toEqual([]);
    expect((await call("POST", "/campanhas")).status).toBe(400);
  });

  it("400 se a unidade/serviço não existem ou o serviço não pertence à unidade (mesma validação da agenda)", async () => {
    prismaMock.service.findUnique.mockResolvedValue({ id: 2, unitId: 9, isActive: true });
    const res = await call("POST", "/campanhas", validCampaign);
    expect(res.status).toBe(400);
    expect((await res.json()).fields.serviceId).toMatch(/não pertence/);
    prismaMock.unit.findUnique.mockResolvedValue(null);
    expect((await (await call("POST", "/campanhas", validCampaign)).json()).fields.unitId).toMatch(/não encontrada/);
    prismaMock.unit.findUnique.mockResolvedValue({ id: 1, isActive: true });
    prismaMock.service.findUnique.mockResolvedValue(null);
    const noService = await call("POST", "/campanhas", validCampaign);
    expect(noService.status).toBe(400);
    expect((await noService.json()).fields.serviceId).toMatch(/não encontrado/);
    expect(prismaMock.captacaoCampanha.create).not.toHaveBeenCalled();
  });

  it("409 CAMPAIGN_CONFLICT por campo quando slug/código já existem em outra campanha", async () => {
    prismaMock.captacaoCampanha.findMany.mockResolvedValue([{ slug: "novembro-vermelho", campaignCode: "OUTRO-1" }]);
    const res = await call("POST", "/campanhas", validCampaign);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("CAMPAIGN_CONFLICT");
    expect(body.fields).toEqual({ slug: "Em uso" });
    prismaMock.captacaoCampanha.findMany.mockResolvedValue([{ slug: "x", campaignCode: "NV-2026" }]);
    expect((await (await call("POST", "/campanhas", validCampaign)).json()).fields).toEqual({ campaignCode: "Em uso" });
    expect(prismaMock.captacaoCampanha.create).not.toHaveBeenCalled();
  });

  it("corrida pega pelo UNIQUE do banco (P2002) => 409 sem vazar o erro do driver", async () => {
    prismaMock.captacaoCampanha.create.mockRejectedValue(Object.assign(new Error("Unique constraint failed on campaign_code"), { code: "P2002" }));
    const res = await call("POST", "/campanhas", validCampaign);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.fields).toEqual({ campaignCode: "Em uso" });
    expect(JSON.stringify(body)).not.toMatch(/Unique constraint/);
  });

  it("auditoria é fail-closed: se não grava, a transação inteira é desfeita e a resposta é 500", async () => {
    prismaMock.captacaoAuditLog.createMany.mockRejectedValue(new Error("audit down"));
    const res = await call("POST", "/campanhas", validCampaign);
    expect(res.status).toBe(500);
    expect(rollbacks).toBe(1);
    expect(prismaMock.captacaoCampanha.create).toHaveBeenCalledTimes(1); // escrita dentro da transação que foi desfeita
  });
});

describe("GET /campanhas e /campanhas/:id", () => {
  it("lista com filtros, paginação e indicadores AGREGADOS (sem dado pessoal)", async () => {
    prismaMock.captacaoCampanha.findMany.mockResolvedValue([campanhaRow({ id: 1 }), campanhaRow({ id: 2, slug: "outra", campaignCode: "OUT-1" })]);
    prismaMock.captacaoCampanha.count.mockResolvedValue(2);
    prismaMock.captacaoAgenda.findMany.mockResolvedValue([
      { id: 11, campanhaId: 1 },
      { id: 12, campanhaId: 1 },
      { id: 13, campanhaId: 2 },
    ]);
    prismaMock.captacaoAgendamento.groupBy.mockResolvedValue([
      { agendaId: 11, status: "AGENDADO", _count: { _all: 4 } },
      { agendaId: 12, status: "COMPARECEU", _count: { _all: 30 } },
      { agendaId: 11, status: "COMPARECEU", _count: { _all: 20 } },
      { agendaId: 12, status: "FALTOU", _count: { _all: 5 } },
      { agendaId: 12, status: "CANCELADO", _count: { _all: 2 } },
      { agendaId: 13, status: "AGENDADO", _count: { _all: 1 } },
    ]);
    const res = await call("GET", "/campanhas?status=DRAFT&unitId=1&actionType=MUTIRAO&q=novem&page=2&limit=5");
    expect(res.status).toBe(200);
    const where = prismaMock.captacaoCampanha.findMany.mock.calls[0][0];
    expect(where.where).toMatchObject({ status: "DRAFT", unitId: 1, actionType: "MUTIRAO" });
    expect(where.where.OR).toHaveLength(3);
    expect(where).toMatchObject({ skip: 5, take: 5 });
    const body = await res.json();
    expect(body).toMatchObject({ total: 2, page: 2, limit: 5 });
    expect(body.items[0].indicators).toEqual({
      totalAgendas: 2,
      scheduled: 4,
      attended: 50,
      noShow: 5,
      cancelled: 2,
      progress: { donors: { goal: 100, value: 50, pct: 50 }, appointments: { goal: 200, value: 59, pct: 30 } },
    });
    expect(body.items[1].indicators).toMatchObject({ totalAgendas: 1, scheduled: 1, attended: 0 });
    // só contagens: o groupBy não lê nenhuma coluna pessoal
    const groupArgs = prismaMock.captacaoAgendamento.groupBy.mock.calls[0][0];
    expect(groupArgs.by).toEqual(["agendaId", "status"]);
    expect(groupArgs).not.toHaveProperty("select");
    expect(JSON.stringify(body)).not.toMatch(/donorName|donorEmail|donorCpf|personKey/);
  });

  it("B4: curingas do LIKE em q (%, _, \\) são escapados e casam literalmente", async () => {
    prismaMock.captacaoCampanha.findMany.mockResolvedValue([]);
    prismaMock.captacaoCampanha.count.mockResolvedValue(0);
    expect((await call("GET", `/campanhas?q=${encodeURIComponent("50%_a\\b")}`)).status).toBe(200);
    const where = prismaMock.captacaoCampanha.findMany.mock.calls.at(-1)![0].where;
    expect(where.OR[0]).toEqual({ name: { contains: "50\\%\\_a\\\\b", mode: "insensitive" } });
    expect(where.OR[1].slug.contains).toBe("50\\%\\_a\\\\b");
    expect(where.OR[2].campaignCode.contains).toBe("50\\%\\_A\\\\B");
  });

  it("400 para query desconhecida ou inválida", async () => {
    for (const q of ["?foo=1", "?limit=1000", "?status=NOPE", "?unitId=abc"]) {
      expect((await call("GET", `/campanhas${q}`)).status, q).toBe(400);
    }
  });

  it("detalhe: campos completos, status efetivo, agendas vinculadas e sugestão de pré-preenchimento", async () => {
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ status: "ACTIVE", endsOn: new Date("2026-10-31T00:00:00Z") }));
    prismaMock.captacaoAgenda.findMany.mockImplementation(async (args: any) =>
      args.select?.slug
        ? [{ id: 11, slug: "mutirao-sede", name: "Mutirão sede", status: "DRAFT" }]
        : [{ id: 11, campanhaId: 1 }],
    );
    const res = await call("GET", "/campanhas/1");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      id: 1,
      status: "ACTIVE",
      effectiveStatus: "ENDED", // ENDED derivado: o fim (31/10) já passou em 02/11
      budgetPlanned: 1500.5,
      internalNotes: "nota interna",
      priorityBloodTypes: ["O-"],
      agendas: [{ id: 11, slug: "mutirao-sede", name: "Mutirão sede", status: "DRAFT" }],
    });
    // M2: a descrição da agenda é pública; a description (interna) da campanha nunca entra na sugestão
    expect(JSON.stringify(body.agendaPrefill)).not.toContain("Mutirão de doação");
    expect(body.agendaPrefill).toEqual({
      slug: "novembro-vermelho",
      name: "Novembro Vermelho",
      description: "Doe sangue, salve vidas",
      instructions: "Hidrate-se",
      unitId: 1,
      serviceId: 2,
      timezone: "America/Sao_Paulo",
      startsOn: "2026-11-01",
      endsOn: "2026-10-31",
      minAge: null,
      maxAge: null,
      acceptsMinors: false,
      requiredFields: null,
    });
    expect(body.requiredFields).toBeNull();
  });

  it("DTO traz os nomes reais de unidade e serviço (include, sem N+1) e fallback quando a referência foi removida", async () => {
    const body = await (await call("GET", "/campanhas/1")).json();
    expect(body).toMatchObject({ unitId: 1, serviceId: 2, unitName: "Unidade Centro", serviceName: "Coleta" });
    expect(prismaMock.captacaoCampanha.findUnique.mock.calls[0][0].include).toMatchObject({
      unit: { select: { name: true } },
      service: { select: { name: true } },
    });
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ unit: null, service: null }));
    const removed = await (await call("GET", "/campanhas/1")).json();
    expect(removed).toMatchObject({ unitName: "Unidade removida", serviceName: "Serviço removido" });
    prismaMock.captacaoCampanha.findMany.mockResolvedValue([campanhaRow({ id: 3 })]);
    prismaMock.captacaoCampanha.count.mockResolvedValue(1);
    const list = await (await call("GET", "/campanhas")).json();
    expect(list.items[0]).toMatchObject({ unitName: "Unidade Centro", serviceName: "Coleta" });
    expect(prismaMock.captacaoCampanha.findMany.mock.calls.at(-1)[0].include).toMatchObject({ unit: { select: { name: true } } });
  });

  it("requiredFields gravado (ou lixo) é lido com segurança; o prefill aplica a regra de idade", async () => {
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ requiredFields: { cpf: "OPTIONAL" }, minAge: 16, acceptsMinors: true }));
    const body = await (await call("GET", "/campanhas/1")).json();
    expect(body.requiredFields).toEqual({ cpf: "OPTIONAL" });
    expect(body.agendaPrefill.requiredFields).toEqual({ cpf: "OPTIONAL", birthDate: "REQUIRED" });
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ requiredFields: { foo: "X" } }));
    const junk = await (await call("GET", "/campanhas/1")).json();
    expect(junk.requiredFields).toBeNull();
    expect(junk.agendaPrefill.requiredFields).toBeNull();
  });

  it("404 e 400 de id", async () => {
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(null);
    expect((await call("GET", "/campanhas/9")).status).toBe(404);
    expect((await call("GET", "/campanhas/abc")).status).toBe(400);
    expect((await call("PUT", "/campanhas/0", {})).status).toBe(400);
  });
});

describe("PUT /agendas/:id de agenda vinculada: unidade/serviço/fuso travados nos da campanha", () => {
  const linkedAgenda = () => agendaRow({ campanhaId: 1 });

  it("trocar unidade/serviço/fuso para valor diferente do da campanha => 409 CAMPAIGN_LOCKED_FIELDS; nada gravado", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linkedAgenda());
    prismaMock.service.findUnique.mockResolvedValue({ id: 5, unitId: 3, isActive: true });
    prismaMock.unit.findUnique.mockResolvedValue({ id: 3, isActive: true });
    const res = await call("PUT", "/agendas/1", { unitId: 3, serviceId: 5, timezone: "America/Manaus" });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ code: "CAMPAIGN_LOCKED_FIELDS", lockedFields: ["unitId", "serviceId", "timezone"] });
    expect(prismaMock.captacaoAgenda.update).not.toHaveBeenCalled();
  });

  it("valores iguais aos da campanha e outros campos seguem editáveis", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linkedAgenda());
    prismaMock.captacaoAgenda.update.mockResolvedValue(linkedAgenda());
    const cur = campanhaRow();
    expect((await call("PUT", "/agendas/1", { unitId: cur.unitId, serviceId: cur.serviceId, timezone: cur.timezone, name: "Novo" })).status).toBe(200);
  });

  it("agenda avulsa (sem campanhaId) continua livre", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow());
    prismaMock.captacaoAgenda.update.mockResolvedValue(agendaRow());
    expect((await call("PUT", "/agendas/1", { timezone: "America/Manaus" })).status).toBe(200);
  });
});

describe("tipo de ação da campanha (actionTypeId)", () => {
  const seed = (nome: string, nomeKey: string, id = 5, ativo = true) => tipoAcaoRow({ id, nome, nomeKey, ativo });

  it("POST: grava actionTypeId e o código LEGADO do tipo semeado; DTO devolve id, nome, descrição e o actionType antigo", async () => {
    const res = await call("POST", "/campanhas", validCampaign);
    expect(res.status).toBe(201);
    expect(prismaMock.captacaoTipoAcao.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 2 } }));
    expect(prismaMock.captacaoCampanha.create.mock.calls[0][0].data).toMatchObject({ actionTypeId: 2, actionType: "MUTIRAO" });
    expect(await res.json()).toMatchObject({
      actionType: "MUTIRAO",
      actionTypeId: 2,
      actionTypeName: "Mutirão",
      actionTypeDescription: "Esforço concentrado em poucos dias, com mais vagas e equipe reforçada.",
    });
  });

  it("POST: tipo criado pela gestão (fora dos 7) grava OUTRO no código legado", async () => {
    prismaMock.captacaoTipoAcao.findUnique.mockResolvedValue(seed("Feira de saúde", "feira de saude", 9));
    await call("POST", "/campanhas", { ...validCampaign, actionTypeId: 9 });
    expect(prismaMock.captacaoCampanha.create.mock.calls[0][0].data).toMatchObject({ actionTypeId: 9, actionType: "OUTRO" });
  });

  it("POST: tipo inexistente => 400 VALIDATION_ERROR em actionTypeId, sem gravar nem auditar", async () => {
    prismaMock.captacaoTipoAcao.findUnique.mockResolvedValue(null);
    const res = await call("POST", "/campanhas", { ...validCampaign, actionTypeId: 999 });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "VALIDATION_ERROR", fields: { actionTypeId: "Tipo de ação não encontrado" } });
    expect(prismaMock.captacaoCampanha.create).not.toHaveBeenCalled();
    expect(auditRows()).toEqual([]);
  });

  it("POST: tipo INATIVO não pode ser escolhido em campanha nova", async () => {
    prismaMock.captacaoTipoAcao.findUnique.mockResolvedValue(seed("Antigo", "antigo", 9, false));
    const res = await call("POST", "/campanhas", { ...validCampaign, actionTypeId: 9 });
    expect(res.status).toBe(400);
    expect((await res.json()).fields).toEqual({ actionTypeId: "Tipo de ação inativo" });
    expect(prismaMock.captacaoCampanha.create).not.toHaveBeenCalled();
  });

  it("POST: o enum antigo (actionType) não é mais aceito na entrada (.strict) e sem actionTypeId => 400", async () => {
    const { actionTypeId: _omit, ...legacy } = validCampaign;
    expect((await call("POST", "/campanhas", { ...legacy, actionType: "MUTIRAO" })).status).toBe(400);
    expect((await call("POST", "/campanhas", { ...validCampaign, actionType: "MUTIRAO" })).status).toBe(400);
  });

  it("POST: FK violada por corrida (tipo apagado entre a conferência e o INSERT) => 400 em actionTypeId, não vaza o erro do driver", async () => {
    prismaMock.captacaoCampanha.create.mockRejectedValue(Object.assign(new Error("Foreign key constraint violated on action_type_id"), { code: "P2003" }));
    const res = await call("POST", "/campanhas", validCampaign);
    expect(res.status).toBe(400);
    expect((await res.json()).fields).toEqual({ actionTypeId: "Tipo de ação não encontrado" });
  });

  it("PUT: trocar para outro tipo ativo regrava o código legado; trocar para inativo ou inexistente => 400", async () => {
    prismaMock.captacaoTipoAcao.findUnique.mockResolvedValue(seed("Campanha online", "campanha online", 3));
    expect((await call("PUT", "/campanhas/1", { actionTypeId: 3 })).status).toBe(200);
    expect(lastCampaignUpdate()).toMatchObject({ actionTypeId: 3, actionType: "CAMPANHA_ONLINE" });
    prismaMock.captacaoCampanha.update.mockClear();

    prismaMock.captacaoTipoAcao.findUnique.mockResolvedValue(seed("Antigo", "antigo", 9, false));
    const inactive = await call("PUT", "/campanhas/1", { actionTypeId: 9 });
    expect(inactive.status).toBe(400);
    expect((await inactive.json()).fields).toEqual({ actionTypeId: "Tipo de ação inativo" });

    prismaMock.captacaoTipoAcao.findUnique.mockResolvedValue(null);
    expect((await call("PUT", "/campanhas/1", { actionTypeId: 404 })).status).toBe(400);
    expect(prismaMock.captacaoCampanha.update).not.toHaveBeenCalled();
  });

  it("PUT: campanha que JÁ usa um tipo inativo continua editável (reenviar o mesmo actionTypeId não consulta nem recusa)", async () => {
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ actionTypeId: 9, actionType: "OUTRO", tipoAcao: { id: 9, nome: "Antigo", descricao: null } }));
    prismaMock.captacaoTipoAcao.findUnique.mockResolvedValue(seed("Antigo", "antigo", 9, false));
    const res = await call("PUT", "/campanhas/1", { actionTypeId: 9, name: "Renomeada" });
    expect(res.status).toBe(200);
    expect(prismaMock.captacaoTipoAcao.findUnique).not.toHaveBeenCalled();
    expect(lastCampaignUpdate()).toMatchObject({ name: "Renomeada", actionTypeId: 9 });
    expect(lastCampaignUpdate()).not.toHaveProperty("actionType");
    expect((await call("PUT", "/campanhas/1", { description: "outra" })).status).toBe(200);
  });

  it("GET: filtro por actionTypeId (e o legado actionType continua valendo)", async () => {
    await call("GET", "/campanhas?actionTypeId=3");
    expect(prismaMock.captacaoCampanha.findMany.mock.calls[0][0].where).toMatchObject({ actionTypeId: 3 });
    expect((await call("GET", "/campanhas?actionTypeId=abc")).status).toBe(400);
  });
});

describe("PUT /campanhas/:id", () => {
  it("patch parcial: só os campos enviados são gravados; auditoria leva os NOMES dos campos, nunca valores", async () => {
    const res = await call("PUT", "/campanhas/1", { name: "Novo nome", internalNotes: "novo segredo", goalBags: null });
    expect(res.status).toBe(200);
    expect(lastCampaignUpdate()).toEqual({ name: "Novo nome", internalNotes: "novo segredo", goalBags: null });
    expect(auditRows()).toEqual([
      expect.objectContaining({ action: "UPDATE_CAMPAIGN", userId: 42, details: { campaignId: 1, fields: ["goalBags", "internalNotes", "name"] } }),
    ]);
    expect(JSON.stringify(auditRows())).not.toMatch(/novo segredo|Novo nome/);
    expect(prismaMock.lockLog).toEqual(["campanha:UPDATE"]);
  });

  it("goalByBloodType null limpa a coluna (Prisma.DbNull = SQL NULL, nunca JsonNull: a CHECK recusa JSON null) e o mapa válido é gravado", async () => {
    await call("PUT", "/campanhas/1", { goalByBloodType: null });
    expect(String(lastCampaignUpdate().goalByBloodType)).toBe("Prisma.DbNull");
    await call("PUT", "/campanhas/1", { goalByBloodType: { "O-": 40 } });
    expect(lastCampaignUpdate().goalByBloodType).toEqual({ "O-": 40 });
  });

  it("requiredFields: null volta ao padrão (DbNull); só o NOME aparece na auditoria; não invalida a disponibilidade", async () => {
    setCachedAvailability("a", "2026-11-03", "2026-11-03", 11, { cached: true });
    prismaMock.captacaoAgenda.findMany.mockResolvedValue([{ id: 11, campanhaId: 1 }]);
    const res = await call("PUT", "/campanhas/1", { requiredFields: null });
    expect(res.status).toBe(200);
    expect(String(lastCampaignUpdate().requiredFields)).toBe("Prisma.DbNull");
    await call("PUT", "/campanhas/1", { requiredFields: { cpf: "REQUIRED" } });
    expect(lastCampaignUpdate().requiredFields).toEqual({ cpf: "REQUIRED" });
    const json = JSON.stringify(auditRows());
    expect(json).toContain("requiredFields");
    expect(json).not.toMatch(/REQUIRED/);
    expect(getCachedAvailability("a", "2026-11-03", "2026-11-03")).toEqual({ cached: true });
  });

  it("PUT só de idade reflete no requiredFields gravado e no prefill (birthDate REQUIRED); sem requiredFields segue null", async () => {
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ requiredFields: { cpf: "OPTIONAL" } }));
    const res = await call("PUT", "/campanhas/1", { minAge: 18 });
    expect(res.status).toBe(200);
    expect(lastCampaignUpdate()).toEqual({ minAge: 18, requiredFields: { cpf: "OPTIONAL", birthDate: "REQUIRED" } });
    expect((await res.json()).agendaPrefill.requiredFields).toEqual({ cpf: "OPTIONAL", birthDate: "REQUIRED" });
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow());
    const plain = await call("PUT", "/campanhas/1", { minAge: 18 });
    expect(lastCampaignUpdate()).toEqual({ minAge: 18 });
    expect((await plain.json()).agendaPrefill.requiredFields).toBeNull();
  });

  it("patch vazio é no-op: nem toca no banco de escrita nem audita", async () => {
    const res = await call("PUT", "/campanhas/1", {});
    expect(res.status).toBe(200);
    expect(prismaMock.captacaoCampanha.update).not.toHaveBeenCalled();
    expect(auditRows()).toEqual([]);
  });

  it("status e campos desconhecidos são recusados (status só pelo PATCH /status)", async () => {
    expect((await call("PUT", "/campanhas/1", { status: "ACTIVE" })).status).toBe(400);
    expect((await call("PUT", "/campanhas/1", { campanhaId: 2 })).status).toBe(400);
    expect(prismaMock.captacaoCampanha.update).not.toHaveBeenCalled();
  });

  it("invariantes sobre o ESTADO FINAL: só endsOn antes do startsOn atual => 400; idade/ parceiro idem", async () => {
    const res = await call("PUT", "/campanhas/1", { endsOn: "2026-10-15" });
    expect(res.status).toBe(400);
    expect((await res.json()).fields.endsOn).toBeTruthy();
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ minAge: 30 }));
    expect((await (await call("PUT", "/campanhas/1", { maxAge: 20 })).json()).fields.maxAge).toBeTruthy();
    expect((await (await call("PUT", "/campanhas/1", { audienceKind: "FECHADO_PARCEIRO" })).json()).fields.partnerId).toBe("Público fechado exige um parceiro");
    expect((await (await call("PUT", "/campanhas/1", { locationType: "PARCEIRO" })).json()).fields.partnerId).toBe("Local parceiro exige um parceiro");
    expect(prismaMock.captacaoCampanha.update).not.toHaveBeenCalled();
  });

  it("período que deixaria agendamentos existentes fora da janela => 409 com a contagem; nada é gravado nem auditado", async () => {
    prismaMock.captacaoAgendamento.count.mockResolvedValue(3);
    const res = await call("PUT", "/campanhas/1", { startsOn: "2026-11-10", endsOn: "2026-11-20" });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ code: "APPOINTMENTS_OUTSIDE_PERIOD", appointmentsOutside: 3 });
    expect(body.fields).toHaveProperty("startsOn");
    // só os que OCUPAM vaga, nas agendas da campanha, com slotDate fora de [novo início, novo fim]
    const where = prismaMock.captacaoAgendamento.count.mock.calls[0][0].where;
    expect(where.agenda).toEqual({ campanhaId: 1 });
    expect(where.AND[1].OR).toEqual([{ slotDate: { lt: new Date("2026-11-10T00:00:00Z") } }, { slotDate: { gt: new Date("2026-11-20T00:00:00Z") } }]);
    expect(where.AND[0]).toHaveProperty("OR"); // activeWhere: AGENDADO ou pendente no prazo
    expect(prismaMock.captacaoCampanha.update).not.toHaveBeenCalled();
    expect(auditRows()).toEqual([]);
  });

  it("período OK: grava, audita e INVALIDA o cache de disponibilidade das agendas vinculadas (só delas)", async () => {
    prismaMock.captacaoAgenda.findMany.mockImplementation(async (args: any) => (args.select?.slug ? [{ id: 11, slug: "a", name: "A", status: "ACTIVE" }] : []));
    setCachedAvailability("a", "2026-11-03", "2026-11-03", 11, { cached: true });
    setCachedAvailability("b", "2026-11-03", "2026-11-03", 99, { cached: true });
    const res = await call("PUT", "/campanhas/1", { endsOn: "2026-12-15" });
    expect(res.status).toBe(200);
    expect(lastCampaignUpdate()).toEqual({ endsOn: new Date("2026-12-15T00:00:00Z") });
    expect(getCachedAvailability("a", "2026-11-03", "2026-11-03")).toBeUndefined();
    expect(getCachedAvailability("b", "2026-11-03", "2026-11-03")).toEqual({ cached: true });
  });

  it("mudar a janela de inscrição (instante) também invalida o cache das agendas vinculadas", async () => {
    prismaMock.captacaoAgenda.findMany.mockImplementation(async (args: any) => (args.select?.slug ? [{ id: 11, slug: "a", name: "A", status: "ACTIVE" }] : []));
    setCachedAvailability("a", "2026-11-03", "2026-11-03", 11, { cached: true });
    const res = await call("PUT", "/campanhas/1", { bookingOpensAt: "2026-11-05T10:00:00-03:00" });
    expect(res.status).toBe(200);
    expect(getCachedAvailability("a", "2026-11-03", "2026-11-03")).toBeUndefined();
  });

  it("unidade/serviço/fuso: com agendas vinculadas => 409 CAMPAIGN_LOCKED_FIELDS com a lista dos campos; nada gravado", async () => {
    prismaMock.captacaoAgenda.count.mockResolvedValue(2);
    prismaMock.service.findUnique.mockResolvedValue({ id: 5, unitId: 3, isActive: true });
    prismaMock.unit.findUnique.mockResolvedValue({ id: 3, isActive: true });
    const res = await call("PUT", "/campanhas/1", { unitId: 3, serviceId: 5, timezone: "America/Manaus", name: "Nome novo" });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ code: "CAMPAIGN_LOCKED_FIELDS", lockedFields: ["unitId", "serviceId", "timezone"] });
    expect(Object.keys(body.fields)).toEqual(["unitId", "serviceId", "timezone"]);
    expect(prismaMock.captacaoCampanha.update).not.toHaveBeenCalled();
    expect(auditRows()).toEqual([]);
  });

  it("com agendas, reenviar os MESMOS valores de unidade/serviço/fuso não é mudança (200)", async () => {
    prismaMock.captacaoAgenda.count.mockResolvedValue(2);
    const cur = campanhaRow();
    const res = await call("PUT", "/campanhas/1", { unitId: cur.unitId, serviceId: cur.serviceId, timezone: cur.timezone });
    expect(res.status).toBe(200);
  });

  it("sem agendas vinculadas, unidade/serviço/fuso continuam editáveis", async () => {
    prismaMock.captacaoAgenda.count.mockResolvedValue(0);
    const res = await call("PUT", "/campanhas/1", { timezone: "America/Manaus" });
    expect(res.status).toBe(200);
    expect(lastCampaignUpdate()).toEqual({ timezone: "America/Manaus" });
  });

  it("mudar só dados que não são o período não mexe no cache nem conta agendamentos", async () => {
    setCachedAvailability("a", "2026-11-03", "2026-11-03", 11, { cached: true });
    await call("PUT", "/campanhas/1", { name: "Outro" });
    expect(prismaMock.captacaoAgendamento.count).not.toHaveBeenCalled();
    expect(getCachedAvailability("a", "2026-11-03", "2026-11-03")).toEqual({ cached: true });
  });

  it("slug/código de outra campanha => 409; o próprio valor atual não conflita", async () => {
    prismaMock.captacaoCampanha.findMany.mockResolvedValue([{ slug: "ocupado", campaignCode: "X-1" }]);
    const res = await call("PUT", "/campanhas/1", { slug: "ocupado" });
    expect(res.status).toBe(409);
    expect((await res.json()).fields).toEqual({ slug: "Em uso" });
    prismaMock.captacaoCampanha.findMany.mockClear();
    expect((await call("PUT", "/campanhas/1", { slug: "novembro-vermelho", name: "Mesmo slug" })).status).toBe(200);
    expect(prismaMock.captacaoCampanha.findMany).not.toHaveBeenCalled();
  });

  it("troca de serviço revalida unidade/serviço; 404 se a campanha não existe; falha da auditoria desfaz", async () => {
    prismaMock.service.findUnique.mockResolvedValue({ id: 5, unitId: 9, isActive: true });
    expect((await call("PUT", "/campanhas/1", { serviceId: 5 })).status).toBe(400);
    // Editar para unidade inexistente também é recusado (nada é gravado).
    prismaMock.unit.findUnique.mockResolvedValue(null);
    const ghostUnit = await call("PUT", "/campanhas/1", { unitId: 404 });
    expect(ghostUnit.status).toBe(400);
    expect((await ghostUnit.json()).fields.unitId).toMatch(/não encontrada/);
    expect(prismaMock.captacaoCampanha.update).not.toHaveBeenCalled();
    prismaMock.unit.findUnique.mockResolvedValue({ id: 1, isActive: true });
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(null);
    expect((await call("PUT", "/campanhas/1", { name: "x1" })).status).toBe(404);
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow());
    prismaMock.captacaoAuditLog.createMany.mockRejectedValue(new Error("audit down"));
    setCachedAvailability("a", "2026-11-03", "2026-11-03", 11, { cached: true });
    const res = await call("PUT", "/campanhas/1", { name: "Outro nome" });
    expect(res.status).toBe(500);
    expect(rollbacks).toBe(1);
  });
});

describe("PATCH /campanhas/:id/status", () => {
  it("DRAFT -> ACTIVE: grava, audita from/to (só ids e status) e invalida o cache das agendas", async () => {
    prismaMock.captacaoAgenda.findMany.mockImplementation(async (args: any) => (args.select?.slug ? [{ id: 11, slug: "a", name: "A", status: "ACTIVE" }] : []));
    setCachedAvailability("a", "2026-11-03", "2026-11-03", 11, { cached: true });
    const res = await call("PATCH", "/campanhas/1/status", { status: "ACTIVE" });
    expect(res.status).toBe(200);
    expect(lastCampaignUpdate()).toEqual({ status: "ACTIVE" });
    expect(auditRows()).toEqual([expect.objectContaining({ action: "SET_CAMPAIGN_STATUS", userId: 42, details: { campaignId: 1, from: "DRAFT", to: "ACTIVE" } })]);
    expect(getCachedAvailability("a", "2026-11-03", "2026-11-03")).toBeUndefined();
    expect(prismaMock.lockLog).toEqual(["campanha:UPDATE"]);
  });

  it("transições válidas: ACTIVE -> PAUSED -> ACTIVE -> ENDED; CANCELLED a partir de qualquer não terminal", async () => {
    const steps: Array<[string, string]> = [["ACTIVE", "PAUSED"], ["PAUSED", "ACTIVE"], ["ACTIVE", "ENDED"], ["DRAFT", "CANCELLED"], ["PAUSED", "CANCELLED"]];
    for (const [from, to] of steps) {
      prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ status: from }));
      expect((await call("PATCH", "/campanhas/1/status", { status: to })).status, `${from}->${to}`).toBe(200);
    }
  });

  it("transição inválida => 409 INVALID_TRANSITION com from/to, sem gravar nem auditar", async () => {
    const cases: Array<[string, string]> = [["DRAFT", "PAUSED"], ["ENDED", "ACTIVE"], ["CANCELLED", "ACTIVE"], ["ACTIVE", "ACTIVE"], ["ACTIVE", "DRAFT"]];
    for (const [from, to] of cases) {
      prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ status: from }));
      const res = await call("PATCH", "/campanhas/1/status", { status: to });
      expect(res.status, `${from}->${to}`).toBe(409);
      expect(await res.json()).toMatchObject({ code: "INVALID_TRANSITION", from, to });
    }
    expect(prismaMock.captacaoCampanha.update).not.toHaveBeenCalled();
    expect(auditRows()).toEqual([]);
  });

  it("ENDED derivado: ACTIVE/PAUSED com fim passado é terminal (nada de pausar/reativar à mão)", async () => {
    for (const status of ["ACTIVE", "PAUSED"]) {
      prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ status, endsOn: new Date("2026-11-01T00:00:00Z") }));
      for (const to of ["PAUSED", "ACTIVE", "ENDED"]) {
        const res = await call("PATCH", "/campanhas/1/status", { status: to });
        expect(res.status, `${status}->${to}`).toBe(409);
        expect((await res.json()).from).toBe("ENDED");
      }
    }
  });

  it("ativar campanha cujo período já terminou => 400 (ajuste a data de fim antes)", async () => {
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ status: "DRAFT", endsOn: new Date("2026-11-01T00:00:00Z") }));
    const res = await call("PATCH", "/campanhas/1/status", { status: "ACTIVE" });
    expect(res.status).toBe(400);
    expect((await res.json()).fields.status).toMatch(/período já terminou/);
    expect(prismaMock.captacaoCampanha.update).not.toHaveBeenCalled();
  });

  it("corpo inválido, 404 e agendamentos existentes NUNCA são tocados", async () => {
    expect((await call("PATCH", "/campanhas/1/status", { status: "OPEN" })).status).toBe(400);
    expect((await call("PATCH", "/campanhas/1/status", { status: "ACTIVE", x: 1 })).status).toBe(400);
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(null);
    expect((await call("PATCH", "/campanhas/1/status", { status: "ACTIVE" })).status).toBe(404);
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ status: "ACTIVE" }));
    await call("PATCH", "/campanhas/1/status", { status: "CANCELLED" });
    expect(prismaMock.captacaoAgendamento.update).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgendamento.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgendamento.deleteMany).not.toHaveBeenCalled();
  });

  it("auditoria fail-closed: sem trilha, o status não muda (rollback) e o cache não é invalidado", async () => {
    prismaMock.captacaoAuditLog.createMany.mockRejectedValue(new Error("audit down"));
    setCachedAvailability("a", "2026-11-03", "2026-11-03", 11, { cached: true });
    const res = await call("PATCH", "/campanhas/1/status", { status: "ACTIVE" });
    expect(res.status).toBe(500);
    expect(rollbacks).toBe(1);
    expect(getCachedAvailability("a", "2026-11-03", "2026-11-03")).toEqual({ cached: true });
  });
});

describe("DELETE /campanhas/:id", () => {
  it("sem agendas: exclui e audita só o id", async () => {
    const res = await call("DELETE", "/campanhas/1");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(prismaMock.captacaoCampanha.delete).toHaveBeenCalledWith({ where: { id: 1 } });
    expect(auditRows()).toEqual([expect.objectContaining({ action: "DELETE_CAMPAIGN", userId: 42, details: { campaignId: 1 } })]);
  });

  it("com agenda vinculada => 409 HAS_AGENDAS e nada é excluído nem auditado", async () => {
    prismaMock.captacaoAgenda.count.mockResolvedValue(2);
    const res = await call("DELETE", "/campanhas/1");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "HAS_AGENDAS", agendas: 2 });
    expect(prismaMock.captacaoCampanha.delete).not.toHaveBeenCalled();
    expect(auditRows()).toEqual([]);
  });

  it("corrida: a FK RESTRICT do banco (P2003) também vira 409; 404 se não existe", async () => {
    prismaMock.captacaoCampanha.delete.mockRejectedValue(Object.assign(new Error("fk"), { code: "P2003" }));
    expect((await call("DELETE", "/campanhas/1")).status).toBe(409);
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(null);
    expect((await call("DELETE", "/campanhas/1")).status).toBe(404);
  });

  it("auditoria fail-closed: a exclusão é desfeita junto", async () => {
    prismaMock.captacaoAuditLog.createMany.mockRejectedValue(new Error("audit down"));
    expect((await call("DELETE", "/campanhas/1")).status).toBe(500);
    expect(rollbacks).toBe(1);
  });
});

describe("POST /campanhas/:id/agenda", () => {
  beforeEach(() => {
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ status: "ACTIVE" }));
    prismaMock.captacaoAgenda.create.mockImplementation(async ({ data }: any) => ({ ...agendaRow(), id: 3, ...data }));
    prismaMock.captacaoAgenda.findUnique.mockImplementation(async () => ({ ...agendaRow(), id: 3, status: "DRAFT", campanhaId: 1 }));
    prismaMock.captacaoAgendaRegra.createMany.mockResolvedValue({ count: 1 });
    prismaMock.captacaoBloqueio.createMany.mockResolvedValue({ count: 1 });
  });

  const regras = [{ kind: "WEEKLY", weekday: 2, startTime: "08:00", endTime: "12:00", slotIntervalMinutes: 30 }];
  const bloqueios = [{ date: "2026-11-15", reason: "Feriado" }];

  it("201: cria a agenda DRAFT vinculada (campanhaId), com regras e bloqueios, e audita agendaId + campaignId", async () => {
    const res = await call("POST", "/campanhas/1/agenda", { ...validAgenda, regras, bloqueios });
    expect(res.status).toBe(201);
    const data = prismaMock.captacaoAgenda.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ slug: "mutirao-sede", status: "DRAFT", campanhaId: 1, donorEmailMode: "REQUIRED", confirmationMode: "EMAIL_CONFIRM" });
    expect(prismaMock.captacaoAgendaRegra.createMany.mock.calls[0][0].data[0]).toMatchObject({ agendaId: 3, kind: "WEEKLY", weekday: 2, slotIntervalMinutes: 30 });
    expect(prismaMock.captacaoBloqueio.createMany.mock.calls[0][0].data[0]).toMatchObject({ agendaId: 3, date: new Date("2026-11-15T00:00:00Z") });
    expect(auditRows()).toEqual([
      expect.objectContaining({ action: "GENERATE_CAMPAIGN_AGENDA", userId: 42, agendaId: 3, details: { campaignId: 1 } }),
    ]);
    const body = await res.json();
    expect(body.campaignId).toBe(1);
    expect(body.agenda).toMatchObject({ id: 3, campanhaId: 1, status: "DRAFT" });
  });

  it("ORDEM DE LOCK: consentimento global (SHARE) -> campanha (FOR UPDATE)", async () => {
    await call("POST", "/campanhas/1/agenda", validAgenda);
    expect(prismaMock.lockLog).toEqual(["head:SHARE", "campanha:UPDATE"]);
  });

  it("o vínculo vem SÓ da rota: campanhaId no corpo é ignorado", async () => {
    await call("POST", "/campanhas/1/agenda", { ...validAgenda, campanhaId: 99 });
    expect(prismaMock.captacaoAgenda.create.mock.calls[0][0].data.campanhaId).toBe(1);
  });

  it("mesma validação de createAgenda: política de e-mail e consentimento legado", async () => {
    const off = await call("POST", "/campanhas/1/agenda", { ...validAgenda, donorEmailMode: "OFF", requiredFields: {} });
    expect(off.status).toBe(400);
    expect((await off.json()).fields["requiredFields.cpf"]).toBeTruthy();
    const legacy = await call("POST", "/campanhas/1/agenda", { ...validAgenda, privacyNotice: "x" });
    expect(legacy.status).toBe(400);
    expect(prismaMock.captacaoAgenda.create).not.toHaveBeenCalled();
  });

  it("a agenda nasce em rascunho: status ACTIVE/INACTIVE no corpo => 400", async () => {
    for (const status of ["ACTIVE", "INACTIVE"]) {
      const res = await call("POST", "/campanhas/1/agenda", { ...validAgenda, status });
      expect(res.status).toBe(400);
      expect((await res.json()).fields.status).toBeTruthy();
    }
    expect((await call("POST", "/campanhas/1/agenda", { ...validAgenda, status: "DRAFT" })).status).toBe(201);
  });

  it("unidade/serviço precisam ser os da campanha", async () => {
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ status: "ACTIVE", unitId: 4 }));
    const res = await call("POST", "/campanhas/1/agenda", validAgenda);
    expect(res.status).toBe(400);
    expect((await res.json()).fields.unitId).toMatch(/unidade da campanha/);
    expect(prismaMock.captacaoAgenda.create).not.toHaveBeenCalled();
  });

  it("fuso da agenda precisa ser o da campanha (a oferta pública usa o fuso da agenda) => 400 fields.timezone", async () => {
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ status: "ACTIVE" }));
    const res = await call("POST", "/campanhas/1/agenda", { ...validAgenda, timezone: "Asia/Tokyo" });
    expect(res.status).toBe(400);
    expect((await res.json()).fields.timezone).toMatch(/fuso da campanha/);
    expect(prismaMock.captacaoAgenda.create).not.toHaveBeenCalled();
    expect((await call("POST", "/campanhas/1/agenda", { ...validAgenda, timezone: "America/Sao_Paulo" })).status).toBe(201);
  });

  it("campanha ENCERRADA, CANCELADA ou com fim passado (ENDED derivado) => 409 CAMPAIGN_CLOSED", async () => {
    for (const row of [campanhaRow({ status: "ENDED" }), campanhaRow({ status: "CANCELLED" }), campanhaRow({ status: "ACTIVE", endsOn: new Date("2026-10-01T00:00:00Z") })]) {
      prismaMock.captacaoCampanha.findUnique.mockResolvedValue(row);
      const res = await call("POST", "/campanhas/1/agenda", validAgenda);
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("CAMPAIGN_CLOSED");
    }
    // rascunho e pausada podem gerar agenda
    for (const status of ["DRAFT", "PAUSED"]) {
      prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ status }));
      expect((await call("POST", "/campanhas/1/agenda", validAgenda)).status, status).toBe(201);
    }
  });

  it("regras/bloqueios inválidos => 400 e nada é criado; slug de agenda repetido => 409 SLUG_TAKEN", async () => {
    const overlap = [regras[0], { ...regras[0], startTime: "10:00", endTime: "13:00" }];
    expect((await call("POST", "/campanhas/1/agenda", { ...validAgenda, regras: overlap })).status).toBe(400);
    expect((await call("POST", "/campanhas/1/agenda", { ...validAgenda, bloqueios: [{ date: "x" }] })).status).toBe(400);
    expect(prismaMock.captacaoAgenda.create).not.toHaveBeenCalled();
    prismaMock.captacaoAgenda.create.mockRejectedValue(Object.assign(new Error("dup"), { code: "P2002" }));
    const res = await call("POST", "/campanhas/1/agenda", validAgenda);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("SLUG_TAKEN");
  });

  it("404 para campanha inexistente; corpo que não é objeto => 400", async () => {
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(null);
    expect((await call("POST", "/campanhas/1/agenda", validAgenda)).status).toBe(404);
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ status: "ACTIVE" }));
    expect((await call("POST", "/campanhas/1/agenda", [1])).status).toBe(400);
  });

  it("rollback: se a auditoria falha, a agenda (e regras) criadas na transação são desfeitas", async () => {
    prismaMock.captacaoAuditLog.createMany.mockRejectedValue(new Error("audit down"));
    const res = await call("POST", "/campanhas/1/agenda", { ...validAgenda, regras });
    expect(res.status).toBe(500);
    expect(rollbacks).toBe(1);
    expect(prismaMock.captacaoAgenda.create).toHaveBeenCalledTimes(1);
  });

  it("criação avulsa (POST /agendas) segue igual: sem campanhaId, mesmo se vier no corpo", async () => {
    prismaMock.captacaoAgenda.create.mockImplementation(async ({ data }: any) => ({ id: 5, ...agendaRow(), ...data }));
    const res = await call("POST", "/agendas", { ...validAgenda, campanhaId: 1 });
    expect(res.status).toBe(201);
    expect(prismaMock.captacaoAgenda.create.mock.calls[0][0].data).not.toHaveProperty("campanhaId");
    expect(prismaMock.captacaoAgendaRegra.createMany).not.toHaveBeenCalled();
  });
});

describe("bordas de período/status no fuso da campanha e agregados de erro", () => {
  // 03/11 01:30Z = 02/11 22:30 em São Paulo: o dia local da campanha ainda é 02/11.
  const NIGHT = new Date("2026-11-03T01:30:00.000Z");

  it("endsOn = hoje LOCAL (02/11, embora UTC já seja 03/11): ainda não é ENDED e pode ser ativada", async () => {
    vi.setSystemTime(NIGHT);
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ status: "DRAFT", endsOn: new Date("2026-11-02T00:00:00Z") }));
    const res = await call("PATCH", "/campanhas/1/status", { status: "ACTIVE" });
    expect(res.status).toBe(200);
    expect((await res.json()).effectiveStatus).toBe("ACTIVE");
  });

  it("endsOn = ontem LOCAL (01/11): effectiveStatus ENDED na listagem e no detalhe, status gravado preservado", async () => {
    const row = campanhaRow({ status: "ACTIVE", endsOn: new Date("2026-11-01T00:00:00Z") });
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(row);
    prismaMock.captacaoCampanha.findMany.mockResolvedValue([row]);
    prismaMock.captacaoCampanha.count.mockResolvedValue(1);
    for (const body of [await (await call("GET", "/campanhas/1")).json(), (await (await call("GET", "/campanhas")).json()).items[0]]) {
      expect(body).toMatchObject({ status: "ACTIVE", effectiveStatus: "ENDED" });
    }
  });

  it("PUT que move endsOn de uma ACTIVE para o passado: grava (sem agendamentos fora) e a resposta já sai ENDED", async () => {
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ status: "ACTIVE" }));
    prismaMock.captacaoCampanha.update.mockImplementation(async ({ data }: any) => ({ ...campanhaRow({ status: "ACTIVE" }), ...data }));
    const res = await call("PUT", "/campanhas/1", { endsOn: "2026-11-01" });
    expect(res.status).toBe(200);
    expect(lastCampaignUpdate()).toEqual({ endsOn: new Date("2026-11-01T00:00:00Z") });
    expect(await res.json()).toMatchObject({ status: "ACTIVE", effectiveStatus: "ENDED" });
  });

  it("PUT só com startsOn também conta agendamentos fora (limite inferior) e usa o fim ATUAL como teto", async () => {
    prismaMock.captacaoAgendamento.count.mockResolvedValue(1);
    const res = await call("PUT", "/campanhas/1", { startsOn: "2026-11-15" });
    expect(res.status).toBe(409);
    expect((await res.json()).appointmentsOutside).toBe(1);
    const where = prismaMock.captacaoAgendamento.count.mock.calls[0][0].where;
    expect(where.AND[1].OR).toEqual([{ slotDate: { lt: new Date("2026-11-15T00:00:00Z") } }, { slotDate: { gt: new Date("2026-11-30T00:00:00Z") } }]);
  });

  it("PUT com o MESMO período (valores iguais aos atuais) não é mudança de período: nem conta agendamentos", async () => {
    expect((await call("PUT", "/campanhas/1", { startsOn: "2026-11-01", endsOn: "2026-11-30" })).status).toBe(200);
    expect(prismaMock.captacaoAgendamento.count).not.toHaveBeenCalled();
  });

  it("DELETE com agendas: 409 aborta a transação (rollback) e o cache das agendas continua intacto", async () => {
    prismaMock.captacaoAgenda.count.mockResolvedValue(1);
    setCachedAvailability("a", "2026-11-03", "2026-11-03", 11, { cached: true });
    expect((await call("DELETE", "/campanhas/1")).status).toBe(409);
    expect(rollbacks).toBe(1);
    expect(getCachedAvailability("a", "2026-11-03", "2026-11-03")).toEqual({ cached: true });
  });

  it("geração: unidade E serviço diferentes da campanha => 400 com os dois campos, nada criado", async () => {
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ status: "ACTIVE", unitId: 1, serviceId: 2 }));
    prismaMock.unit.findUnique.mockResolvedValue({ id: 8, isActive: true });
    prismaMock.service.findUnique.mockResolvedValue({ id: 9, unitId: 8, isActive: true });
    const res = await call("POST", "/campanhas/1/agenda", { ...validAgenda, unitId: 8, serviceId: 9 });
    expect(res.status).toBe(400);
    const fields = (await res.json()).fields;
    expect(fields.unitId).toMatch(/unidade da campanha/);
    expect(fields.serviceId).toMatch(/serviço da campanha/);
    expect(prismaMock.captacaoAgenda.create).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgendaRegra.createMany).not.toHaveBeenCalled();
    expect(auditRows()).toEqual([]);
    expect(rollbacks).toBe(1);
  });

  it("geração: só o serviço diferente (mesma unidade) => 400 apenas em serviceId", async () => {
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ status: "ACTIVE", unitId: 1, serviceId: 2 }));
    prismaMock.service.findUnique.mockResolvedValue({ id: 3, unitId: 1, isActive: true });
    const res = await call("POST", "/campanhas/1/agenda", { ...validAgenda, serviceId: 3 });
    expect(res.status).toBe(400);
    const fields = (await res.json()).fields;
    expect(Object.keys(fields)).toEqual(["serviceId"]);
    expect(prismaMock.captacaoAgenda.create).not.toHaveBeenCalled();
  });

  it("geração com regras/bloqueios e falha ao gravar os bloqueios: transação desfeita, sem auditoria nem resposta 201", async () => {
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ status: "ACTIVE" }));
    prismaMock.captacaoAgenda.create.mockImplementation(async ({ data }: any) => ({ ...agendaRow(), id: 3, ...data }));
    prismaMock.captacaoAgendaRegra.createMany.mockResolvedValue({ count: 1 });
    prismaMock.captacaoBloqueio.createMany.mockRejectedValue(new Error("db down"));
    const res = await call("POST", "/campanhas/1/agenda", {
      ...validAgenda,
      regras: [{ kind: "WEEKLY", weekday: 2, startTime: "08:00", endTime: "12:00", slotIntervalMinutes: 30 }],
      bloqueios: [{ date: "2026-11-15", reason: "Feriado" }],
    });
    expect(res.status).toBe(500);
    expect(rollbacks).toBe(1);
    expect(auditRows()).toEqual([]);
  });

  it("slug/código duplicados nos dois campos ao mesmo tempo => 409 com ambos", async () => {
    prismaMock.captacaoCampanha.findMany.mockResolvedValue([{ slug: "novembro-vermelho", campaignCode: "NV-2026" }]);
    const res = await call("POST", "/campanhas", validCampaign);
    expect(res.status).toBe(409);
    expect((await res.json()).fields).toEqual({ slug: "Em uso", campaignCode: "Em uso" });
  });
});

describe("authz em duas camadas: o service também recusa o nível atendimento", () => {
  const attendance = { userId: 5, now: NOW, level: "atendimento" as const };

  it("403 MANAGEMENT_ONLY em todas as operações, sem tocar no banco", async () => {
    const ops: Array<() => Promise<unknown>> = [
      () => service.listCampaigns({}, attendance),
      () => service.getCampaign(1, attendance),
      () => service.createCampaign(validCampaign, attendance),
      () => service.updateCampaign(1, { name: "xx" }, attendance),
      () => service.changeCampaignStatus(1, { status: "ACTIVE" }, attendance),
      () => service.deleteCampaign(1, attendance),
      () => service.generateCampaignAgenda(1, validAgenda, attendance),
      () => service.linkCampaignAgenda(1, 5, attendance),
      () => service.unlinkCampaignAgenda(1, 5, attendance),
    ];
    for (const op of ops) await expect(op()).rejects.toMatchObject({ status: 403, code: "MANAGEMENT_ONLY" });
    expect(prismaMock.captacaoCampanha.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.captacaoCampanha.findMany).not.toHaveBeenCalled();
    expect(prismaMock.captacaoCampanha.create).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });
});

describe("vincular/desvincular agenda comum: PUT/DELETE /campanhas/:id/agendas/:agendaId", () => {
  const ACTIVE_CAMPAIGN = () => campanhaRow({ status: "ACTIVE" });
  const free = (over: Record<string, unknown> = {}) => agendaRow({ id: 5, campanhaId: null, ...over });
  const linked = (campanhaId = 1) => agendaRow({ id: 5, campanhaId });

  beforeEach(() => {
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(ACTIVE_CAMPAIGN());
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(free());
    prismaMock.captacaoAgenda.update.mockResolvedValue(free());
    prismaMock.captacaoAgendamento.count.mockResolvedValue(0);
  });

  it("vincula: grava campanhaId, audita agendaId + campaignId, responde {campaignId, agenda} e invalida o cache da agenda", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValueOnce(free()).mockResolvedValue(linked());
    setCachedAvailability("doacao-sangue", "2026-11-03", "2026-11-03", 5, { cached: true });
    const res = await call("PUT", "/campanhas/1/agendas/5");
    expect(res.status).toBe(200);
    expect(prismaMock.captacaoAgenda.update.mock.calls[0][0]).toMatchObject({ where: { id: 5 }, data: { campanhaId: 1 } });
    expect(auditRows()).toEqual([expect.objectContaining({ action: "LINK_CAMPAIGN_AGENDA", userId: 42, agendaId: 5, details: { campaignId: 1, campaignStatus: expect.any(String), agendaStatus: expect.any(String) } })]);
    expect(await res.json()).toMatchObject({ campaignId: 1, agenda: { id: 5, campanhaId: 1 } });
    expect(getCachedAvailability("doacao-sangue", "2026-11-03", "2026-11-03")).toBeUndefined();
  });

  it("ORDEM DE LOCK: consentimento global -> campanha -> agenda", async () => {
    await call("PUT", "/campanhas/1/agendas/5");
    expect(prismaMock.lockLog).toEqual(["head:SHARE", "campanha:UPDATE", "agenda:UPDATE"]);
  });

  it("campanha ainda DRAFT também aceita o vínculo", async () => {
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ status: "DRAFT" }));
    expect((await call("PUT", "/campanhas/1/agendas/5")).status).toBe(200);
  });

  it("idempotente: já vinculada a ESTA campanha => 200 sem gravar nem auditar", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked());
    const res = await call("PUT", "/campanhas/1/agendas/5");
    expect(res.status).toBe(200);
    expect(prismaMock.captacaoAgenda.update).not.toHaveBeenCalled();
    expect(auditRows()).toEqual([]);
  });

  it("agenda de OUTRA campanha => 409 AGENDA_ALREADY_LINKED com o id da campanha atual; nada gravado", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked(9));
    const res = await call("PUT", "/campanhas/1/agendas/5");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "AGENDA_ALREADY_LINKED", campaignId: 9 });
    expect(prismaMock.captacaoAgenda.update).not.toHaveBeenCalled();
    expect(rollbacks).toBe(1);
  });

  it("campanha ENCERRADA, CANCELADA ou com fim passado => 409 CAMPAIGN_CLOSED", async () => {
    for (const row of [campanhaRow({ status: "ENDED" }), campanhaRow({ status: "CANCELLED" }), campanhaRow({ status: "ACTIVE", endsOn: new Date("2026-10-01T00:00:00Z") })]) {
      prismaMock.captacaoCampanha.findUnique.mockResolvedValue(row);
      const res = await call("PUT", "/campanhas/1/agendas/5");
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("CAMPAIGN_CLOSED");
    }
    expect(prismaMock.captacaoAgenda.update).not.toHaveBeenCalled();
  });

  it("unidade, serviço e fuso divergentes => 400 com fields por campo", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(free({ unitId: 3, serviceId: 7, timezone: "America/Manaus" }));
    const res = await call("PUT", "/campanhas/1/agendas/5");
    expect(res.status).toBe(400);
    expect(Object.keys((await res.json()).fields).sort()).toEqual(["serviceId", "timezone", "unitId"]);
    expect(prismaMock.captacaoAgenda.update).not.toHaveBeenCalled();
  });

  it("agendamentos retendo vaga fora do período => 409 APPOINTMENTS_OUTSIDE_PERIOD com a contagem, só da agenda", async () => {
    prismaMock.captacaoAgendamento.count.mockResolvedValue(2);
    const res = await call("PUT", "/campanhas/1/agendas/5");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "APPOINTMENTS_OUTSIDE_PERIOD", appointmentsOutside: 2 });
    const where = prismaMock.captacaoAgendamento.count.mock.calls[0][0].where;
    expect(where.agendaId).toBe(5);
    expect(where.AND[1].OR).toEqual([{ slotDate: { lt: new Date("2026-11-01T00:00:00Z") } }, { slotDate: { gt: new Date("2026-11-30T00:00:00Z") } }]);
    expect(prismaMock.captacaoAgenda.update).not.toHaveBeenCalled();
    expect(auditRows()).toEqual([]);
  });

  it("404: campanha inexistente e agenda inexistente (AGENDA_NOT_FOUND, no vínculo e no desvínculo)", async () => {
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(null);
    expect((await call("PUT", "/campanhas/1/agendas/5")).status).toBe(404);
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(ACTIVE_CAMPAIGN());
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(null);
    const res = await call("PUT", "/campanhas/1/agendas/5");
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe("AGENDA_NOT_FOUND");
    expect((await call("DELETE", "/campanhas/1/agendas/5")).status).toBe(404);
  });

  it("agendaId e id não numéricos => 400 INVALID_ID", async () => {
    expect((await call("PUT", "/campanhas/1/agendas/abc")).status).toBe(400);
    expect((await call("DELETE", "/campanhas/1/agendas/0")).status).toBe(400);
    expect((await call("PUT", "/campanhas/x/agendas/5")).status).toBe(400);
  });

  it("auditoria fail-closed: sem trilha o vínculo é desfeito e o cache não é invalidado", async () => {
    prismaMock.captacaoAuditLog.createMany.mockRejectedValue(new Error("audit down"));
    setCachedAvailability("doacao-sangue", "2026-11-03", "2026-11-03", 5, { cached: true });
    expect((await call("PUT", "/campanhas/1/agendas/5")).status).toBe(500);
    expect(rollbacks).toBe(1);
    expect(getCachedAvailability("doacao-sangue", "2026-11-03", "2026-11-03")).toEqual({ cached: true });
  });

  it("desvincula: grava campanhaId null, audita UNLINK, devolve campanhaId null e invalida o cache", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValueOnce(linked()).mockResolvedValue(free());
    setCachedAvailability("doacao-sangue", "2026-11-03", "2026-11-03", 5, { cached: true });
    const res = await call("DELETE", "/campanhas/1/agendas/5");
    expect(res.status).toBe(200);
    expect(prismaMock.captacaoAgenda.update.mock.calls[0][0]).toMatchObject({ where: { id: 5 }, data: { campanhaId: null } });
    expect(auditRows()).toEqual([expect.objectContaining({ action: "UNLINK_CAMPAIGN_AGENDA", agendaId: 5, details: { campaignId: 1, campaignStatus: expect.any(String), agendaStatus: expect.any(String) } })]);
    expect(await res.json()).toMatchObject({ campaignId: 1, agenda: { id: 5, campanhaId: null } });
    expect(getCachedAvailability("doacao-sangue", "2026-11-03", "2026-11-03")).toBeUndefined();
  });

  it("desvincular: idempotente se já sem campanha (200, sem auditar); agenda de OUTRA campanha => 409", async () => {
    expect((await call("DELETE", "/campanhas/1/agendas/5")).status).toBe(200);
    expect(prismaMock.captacaoAgenda.update).not.toHaveBeenCalled();
    expect(auditRows()).toEqual([]);
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked(9));
    const res = await call("DELETE", "/campanhas/1/agendas/5");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "AGENDA_ALREADY_LINKED", campaignId: 9 });
  });

  it("desvincular é permitido mesmo com a campanha encerrada (libera a agenda)", async () => {
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ status: "ENDED" }));
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked());
    expect((await call("DELETE", "/campanhas/1/agendas/5")).status).toBe(200);
    expect(prismaMock.captacaoAgenda.update).toHaveBeenCalled();
  });
});

describe("GET /agendas: filtros semCampanha e serviceId", () => {
  it("repassa semCampanha=true (campanhaId null), serviceId e unitId; sem filtro nada é restringido", async () => {
    prismaMock.captacaoAgenda.findMany.mockResolvedValue([]);
    await call("GET", "/agendas?unitId=1&serviceId=2&semCampanha=true");
    expect(prismaMock.captacaoAgenda.findMany.mock.calls[0][0].where).toEqual({ unitId: 1, serviceId: 2, campanhaId: null });
    prismaMock.captacaoAgenda.findMany.mockClear();
    await call("GET", "/agendas?semCampanha=false&serviceId=abc");
    expect(prismaMock.captacaoAgenda.findMany.mock.calls[0][0].where).toEqual({});
  });
});

describe("vincular/desvincular agenda: bordas de fuso, cache e consistência", () => {
  const free = (over: Record<string, unknown> = {}) => agendaRow({ id: 5, campanhaId: null, ...over });
  const linked = (campanhaId = 1) => agendaRow({ id: 5, campanhaId });

  beforeEach(() => {
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ status: "ACTIVE" }));
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(free());
    prismaMock.captacaoAgenda.update.mockResolvedValue(free());
    prismaMock.captacaoAgendamento.count.mockResolvedValue(0);
  });

  it("último dia da campanha em data LOCAL (America/Sao_Paulo): 01:00Z de 01/12 ainda é 30/11 => vincula; 03:00Z já é 01/12 => CAMPAIGN_CLOSED", async () => {
    vi.setSystemTime(new Date("2026-12-01T01:00:00Z"));
    expect((await call("PUT", "/campanhas/1/agendas/5")).status).toBe(200);
    prismaMock.captacaoAgenda.update.mockClear();
    vi.setSystemTime(new Date("2026-12-01T03:00:00Z"));
    const res = await call("PUT", "/campanhas/1/agendas/5");
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("CAMPAIGN_CLOSED");
    expect(prismaMock.captacaoAgenda.update).not.toHaveBeenCalled();
  });

  it("a contagem de agendamentos fora do período usa o instante atual (prazo do pendente) e as datas da campanha", async () => {
    await call("PUT", "/campanhas/1/agendas/5");
    const where = prismaMock.captacaoAgendamento.count.mock.calls[0][0].where;
    expect(where.AND[0].OR).toEqual([{ status: "AGENDADO" }, { status: "PENDENTE_CONFIRMACAO", confirmExpiresAt: { gt: NOW } }]);
  });

  it("agenda já vinculada a ESTA campanha: não conta agendamentos (no-op) e não invalida o cache", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked());
    setCachedAvailability("doacao-sangue", "2026-11-03", "2026-11-03", 5, { cached: true });
    expect((await call("PUT", "/campanhas/1/agendas/5")).status).toBe(200);
    expect(prismaMock.captacaoAgendamento.count).not.toHaveBeenCalled();
    expect(getCachedAvailability("doacao-sangue", "2026-11-03", "2026-11-03")).toEqual({ cached: true });
  });

  it("idempotência é verificada ANTES de campanha encerrada: re-vincular agenda já vinculada a campanha ENDED responde 200 sem gravar", async () => {
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ status: "ENDED" }));
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked());
    expect((await call("PUT", "/campanhas/1/agendas/5")).status).toBe(200);
    expect(prismaMock.captacaoAgenda.update).not.toHaveBeenCalled();
  });

  it("campanha encerrada tem precedência sobre agenda de outra campanha (CAMPAIGN_CLOSED, não AGENDA_ALREADY_LINKED)", async () => {
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ status: "CANCELLED" }));
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked(9));
    expect((await (await call("PUT", "/campanhas/1/agendas/5")).json()).code).toBe("CAMPAIGN_CLOSED");
  });

  it("divergência de um único campo reporta só aquele campo (fuso)", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(free({ timezone: "America/Manaus" }));
    const res = await call("PUT", "/campanhas/1/agendas/5");
    expect(res.status).toBe(400);
    expect(Object.keys((await res.json()).fields)).toEqual(["timezone"]);
  });

  it("divergência é checada antes dos agendamentos fora do período (não consulta contagem)", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(free({ unitId: 3 }));
    await call("PUT", "/campanhas/1/agendas/5");
    expect(prismaMock.captacaoAgendamento.count).not.toHaveBeenCalled();
  });

  it("desvincular sem efeito (já sem campanha / de outra campanha) não invalida o cache", async () => {
    setCachedAvailability("doacao-sangue", "2026-11-03", "2026-11-03", 5, { cached: true });
    await call("DELETE", "/campanhas/1/agendas/5");
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked(9));
    await call("DELETE", "/campanhas/1/agendas/5");
    expect(getCachedAvailability("doacao-sangue", "2026-11-03", "2026-11-03")).toEqual({ cached: true });
  });

  it("desvincular de campanha CANCELADA também funciona e não consulta agendamentos", async () => {
    prismaMock.captacaoCampanha.findUnique.mockResolvedValue(campanhaRow({ status: "CANCELLED" }));
    prismaMock.captacaoAgenda.findUnique.mockResolvedValueOnce(linked()).mockResolvedValue(free());
    const res = await call("DELETE", "/campanhas/1/agendas/5");
    expect(res.status).toBe(200);
    expect(prismaMock.captacaoAgendamento.count).not.toHaveBeenCalled();
    expect(auditRows()).toEqual([expect.objectContaining({ action: "UNLINK_CAMPAIGN_AGENDA" })]);
  });

  it("desvincular: auditoria fail-closed (rollback e cache preservado)", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(linked());
    prismaMock.captacaoAuditLog.createMany.mockRejectedValue(new Error("audit down"));
    setCachedAvailability("doacao-sangue", "2026-11-03", "2026-11-03", 5, { cached: true });
    expect((await call("DELETE", "/campanhas/1/agendas/5")).status).toBe(500);
    expect(rollbacks).toBe(1);
    expect(getCachedAvailability("doacao-sangue", "2026-11-03", "2026-11-03")).toEqual({ cached: true });
  });

  it("GET /agendas: status é normalizado em maiúsculas e combina com semCampanha", async () => {
    prismaMock.captacaoAgenda.findMany.mockResolvedValue([]);
    await call("GET", "/agendas?status=active&semCampanha=true");
    expect(prismaMock.captacaoAgenda.findMany.mock.calls[0][0].where).toEqual({ status: "ACTIVE", campanhaId: null });
  });
});
