import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { createPrismaMock } from "../../../../test/prismaMock.ts";
import { NOW, agendaRow, questionarioRow } from "../../../../test/captacaoFixtures.ts";

// Comportamento das rotas admin (auth/RBAC simulados aqui; integração real em captacaoAdmin.rbac.test.ts).
let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));
vi.mock("../../../../platform/auth/authMiddleware.ts", async () => ({
  default: (await import("../../../../test/fakeAuth.ts")).fakeUserAuth(42, () => undefined),
}));

const notifyEmailQueued = vi.fn();
vi.mock("../../infra/emailWorker.ts", () => ({ notifyEmailQueued: (id: unknown) => notifyEmailQueued(id) }));

const captacaoAdmin = (await import("./captacaoAdmin.ts")).default;
const { errorHandler } = await import("../../../../platform/http/errorHandler.ts");
const { setTransport } = await import("../../../../platform/mail/mailer.ts");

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

const validAgenda = {
  slug: "doacao-sangue",
  name: "Doação de sangue",
  unitId: 1,
  serviceId: 2,
  slotCapacity: 2,
  requiredFields: { cpf: "OPTIONAL" },
};

const validQuestionario = {
  title: "Triagem",
  perguntas: [
    { key: "peso_acima_50", text: "Pesa mais de 50 kg?", type: "BOOLEAN" },
    { key: "tatuagem", text: "Fez tatuagem?", type: "SINGLE_CHOICE", opcoes: [{ value: "nao", label: "Não" }, { value: "sim", label: "Sim" }] },
  ],
  regras: [{ perguntaKey: "peso_acima_50", operator: "EQ", value: false }],
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  prismaMock = createPrismaMock();
  setTransport(null);
  notifyEmailQueued.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  prismaMock.unit.findUnique.mockResolvedValue({ id: 1, isActive: true });
  prismaMock.service.findUnique.mockResolvedValue({ id: 2, unitId: 1, isActive: true });
  prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow());
  prismaMock.$queryRaw.mockResolvedValue([{ id: 1 }]);
  prismaMock.captacaoResposta.deleteMany.mockResolvedValue({ count: 0 });
  prismaMock.captacaoEmailOutbox.updateMany.mockResolvedValue({ count: 0 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setTransport(undefined);
});

describe("agendas", () => {
  it("lista com filtros saneados", async () => {
    // findMany da listagem não inclui regras/bloqueios
    prismaMock.captacaoAgenda.findMany.mockResolvedValue([{ ...agendaRow(), regras: undefined, bloqueios: undefined }]);
    const res = await call("GET", "/agendas?unitId=1&status=active");
    expect(res.status).toBe(200);
    expect(prismaMock.captacaoAgenda.findMany.mock.calls[0][0].where).toEqual({ unitId: 1, status: "ACTIVE" });
    const [dto] = await res.json();
    expect(dto.regras).toBeUndefined();
    await call("GET", "/agendas?unitId=abc");
    expect(prismaMock.captacaoAgenda.findMany.mock.calls[1][0].where).toEqual({});
  });

  it("detalhe com regras/bloqueios em datas YYYY-MM-DD; 404 e 400 INVALID_ID", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValueOnce(
      agendaRow({ bloqueios: [{ id: 1, date: new Date("2026-12-25T00:00:00Z"), startTime: null, endTime: null, reason: "Natal" }] }),
    );
    const res = await call("GET", "/agendas/1");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.regras).toHaveLength(7);
    expect(body.bloqueios).toEqual([{ id: 1, date: "2026-12-25", startTime: null, endTime: null, reason: "Natal" }]);

    prismaMock.captacaoAgenda.findUnique.mockResolvedValueOnce(null);
    expect((await call("GET", "/agendas/9")).status).toBe(404);
    const bad = await call("GET", "/agendas/abc");
    expect(bad.status).toBe(400);
    expect((await bad.json()).code).toBe("INVALID_ID");
  });

  it("criar: 400 com fields para corpo inválido", async () => {
    const res = await call("POST", "/agendas", { slug: "Com Espaço", slotCapacity: 0 });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("VALIDATION_ERROR");
    expect(Object.keys(body.fields)).toEqual(expect.arrayContaining(["slug", "name", "unitId", "serviceId", "slotCapacity"]));
    expect(prismaMock.captacaoAgenda.create).not.toHaveBeenCalled();
  });

  it("criar/atualizar rejeitam (400, nunca ignoram) os campos de consentimento que agora são globais", async () => {
    for (const legacy of [
      { privacyNotice: "x".repeat(300) },
      { consentVersion: "v2" },
      { healthConsentText: "saúde" },
      { guardianConsentText: null },
    ]) {
      const [field] = Object.keys(legacy);
      for (const [method, path, body] of [
        ["POST", "/agendas", { ...validAgenda, ...legacy }],
        ["PUT", "/agendas/1", { name: "Novo", ...legacy }],
      ] as const) {
        const res = await call(method, path, body);
        expect(res.status, `${method} ${field}`).toBe(400);
        const json = await res.json();
        expect(json.code).toBe("VALIDATION_ERROR");
        expect(json.fields[field]).toMatch(/global/i);
      }
    }
    expect(prismaMock.captacaoAgenda.create).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgenda.update).not.toHaveBeenCalled();
  });

  it("criar: serviço precisa existir, estar ativo e pertencer à unidade; unidade precisa existir e estar ativa", async () => {
    const cases: [any, any, string, string][] = [
      [{ id: 1, isActive: true }, { id: 2, unitId: 9, isActive: true }, "serviceId", "Serviço não pertence à unidade"],
      [{ id: 1, isActive: true }, { id: 2, unitId: 1, isActive: false }, "serviceId", "Serviço inativo"],
      [{ id: 1, isActive: true }, null, "serviceId", "Serviço não encontrado"],
      [null, { id: 2, unitId: 1, isActive: true }, "unitId", "Unidade não encontrada"],
      [{ id: 1, isActive: false }, { id: 2, unitId: 1, isActive: true }, "unitId", "Unidade inativa"],
    ];
    for (const [unit, svc, field, message] of cases) {
      prismaMock.unit.findUnique.mockResolvedValueOnce(unit);
      prismaMock.service.findUnique.mockResolvedValueOnce(svc);
      const res = await call("POST", "/agendas", validAgenda);
      expect(res.status, message).toBe(400);
      expect((await res.json()).fields[field]).toBe(message);
    }
    expect(prismaMock.captacaoAgenda.create).not.toHaveBeenCalled();
  });

  it("criar: 201 com defaults; slug repetido => 409 SLUG_TAKEN", async () => {
    prismaMock.captacaoAgenda.create.mockImplementation(async ({ data }: any) => ({ id: 3, ...agendaRow(), ...data }));
    const res = await call("POST", "/agendas", validAgenda);
    expect(res.status).toBe(201);
    const data = prismaMock.captacaoAgenda.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ status: "DRAFT", timezone: "America/Sao_Paulo", maxAdvanceDays: 30, minAdvanceMinutes: 0 });

    prismaMock.captacaoAgenda.create.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "P2002" }));
    const dup = await call("POST", "/agendas", validAgenda);
    expect(dup.status).toBe(409);
    expect((await dup.json()).code).toBe("SLUG_TAKEN");
  });

  it("atualizar: revalida unidade/serviço só quando mudam; 404 se não existe", async () => {
    prismaMock.captacaoAgenda.update.mockResolvedValue(agendaRow({ name: "Novo" }));
    expect((await call("PUT", "/agendas/1", { name: "Novo" })).status).toBe(200);
    expect(prismaMock.service.findUnique).not.toHaveBeenCalled();

    prismaMock.service.findUnique.mockResolvedValueOnce({ id: 3, unitId: 7, isActive: true });
    const res = await call("PUT", "/agendas/1", { serviceId: 3 });
    expect(res.status).toBe(400);
    expect((await res.json()).fields.serviceId).toBe("Serviço não pertence à unidade");

    prismaMock.captacaoAgenda.update.mockResolvedValueOnce(agendaRow());
    await call("PUT", "/agendas/1", { requiredFields: { phone: "REQUIRED" } });
    expect(prismaMock.captacaoAgenda.update.mock.calls.at(-1)[0].data).toEqual({ requiredFields: { phone: "REQUIRED" } });

    prismaMock.captacaoAgenda.update.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "P2002" }));
    expect((await call("PUT", "/agendas/1", { slug: "outra" })).status).toBe(409);

    prismaMock.captacaoAgenda.findUnique.mockResolvedValueOnce(null);
    expect((await call("PUT", "/agendas/1", { name: "X Y" })).status).toBe(404);
  });

  it("migration B pendente: CHECK do banco ao criar/ativar/publicar vira 503 CONSENT_MIGRATION_PENDING (nunca 500); outro CHECK segue 500", async () => {
    const pending = () =>
      Object.assign(new Error('new row for relation "captacao_agendas" violates check constraint "captacao_agendas_active_privacy_notice_check"'), {
        code: "23514",
      });
    prismaMock.captacaoAgenda.create.mockRejectedValueOnce(pending());
    const created = await call("POST", "/agendas", validAgenda);
    expect(created.status).toBe(503);
    expect(await created.json()).toMatchObject({ code: "CONSENT_MIGRATION_PENDING" });

    prismaMock.captacaoAgenda.update.mockRejectedValueOnce(pending());
    const activated = await call("PUT", "/agendas/1", { status: "ACTIVE" });
    expect(activated.status).toBe(503);
    expect(JSON.stringify(await activated.json())).not.toContain("violates");

    // CHECK sem nome (driver sem detalhe) numa operação de agenda: também 503
    prismaMock.captacaoAgenda.update.mockRejectedValueOnce(Object.assign(new Error("x"), { code: "23514" }));
    expect((await call("PUT", "/agendas/1", { name: "Outro nome" })).status).toBe(503);

    // Outra constraint CHECK não é "migration pendente": erro inesperado (500 genérico)
    prismaMock.captacaoAgenda.update.mockRejectedValueOnce(
      Object.assign(new Error('violates check constraint "captacao_agendas_outra_check"'), { code: "23514" }),
    );
    expect((await call("PUT", "/agendas/1", { name: "Outro nome" })).status).toBe(500);
  });

  it("excluir: 409 HAS_APPOINTMENTS com agendamentos; 200 sem", async () => {
    prismaMock.captacaoAgendamento.count.mockResolvedValueOnce(3);
    const res = await call("DELETE", "/agendas/1");
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("HAS_APPOINTMENTS");
    expect(prismaMock.captacaoAgenda.deleteMany).not.toHaveBeenCalled();

    prismaMock.captacaoAgendamento.count.mockResolvedValueOnce(0);
    prismaMock.captacaoAgenda.deleteMany.mockResolvedValueOnce({ count: 1 });
    expect((await call("DELETE", "/agendas/1")).status).toBe(200);

    // FK sem agendamento => é a prova de consentimento legada (RESTRICT) que barra
    prismaMock.captacaoAgendamento.count.mockResolvedValueOnce(0).mockResolvedValueOnce(0);
    prismaMock.captacaoAgenda.deleteMany.mockRejectedValueOnce(Object.assign(new Error("fk"), { code: "P2003" }));
    const proof = await call("DELETE", "/agendas/1");
    expect(proof.status).toBe(409);
    expect((await proof.json()).code).toBe("HAS_CONSENT_PROOF");

    // agendamento criado entre a contagem e o delete => continua HAS_APPOINTMENTS
    prismaMock.captacaoAgendamento.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    prismaMock.captacaoAgenda.deleteMany.mockRejectedValueOnce(Object.assign(new Error("fk"), { code: "P2003" }));
    expect((await (await call("DELETE", "/agendas/1")).json()).code).toBe("HAS_APPOINTMENTS");
  });

  it("excluir: FK da convocação por WhatsApp (RESTRICT) => 409 AGENDA_EM_CONVOCACAO, não a mensagem da prova de consentimento", async () => {
    const fk = () => Object.assign(new Error("fk"), { code: "P2003" });
    // convocação vinculada
    prismaMock.captacaoAgendamento.count.mockResolvedValue(0);
    prismaMock.hemovidaConvocacao.count.mockResolvedValueOnce(2);
    prismaMock.captacaoConvocacaoAutoConfig.count.mockResolvedValueOnce(0);
    prismaMock.captacaoAgenda.deleteMany.mockRejectedValueOnce(fk());
    const res = await call("DELETE", "/agendas/1");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: expect.stringMatching(/convocações/), code: "AGENDA_EM_CONVOCACAO" });
    expect(prismaMock.hemovidaConvocacao.count).toHaveBeenCalledWith({ where: { agendaId: 1 } });

    // configurada na convocação automática
    prismaMock.hemovidaConvocacao.count.mockResolvedValueOnce(0);
    prismaMock.captacaoConvocacaoAutoConfig.count.mockResolvedValueOnce(1);
    prismaMock.captacaoAgenda.deleteMany.mockRejectedValueOnce(fk());
    expect((await (await call("DELETE", "/agendas/1")).json()).code).toBe("AGENDA_EM_CONVOCACAO");

    // nada de convocação => continua HAS_CONSENT_PROOF
    prismaMock.hemovidaConvocacao.count.mockResolvedValueOnce(0);
    prismaMock.captacaoConvocacaoAutoConfig.count.mockResolvedValueOnce(0);
    prismaMock.captacaoAgenda.deleteMany.mockRejectedValueOnce(fk());
    expect((await (await call("DELETE", "/agendas/1")).json()).code).toBe("HAS_CONSENT_PROOF");
  });
});

describe("regras, bloqueios e preview", () => {
  it("PUT regras: sobreposição => 400 com fields; válido substitui o conjunto com a agenda travada", async () => {
    const overlap = await call("PUT", "/agendas/1/regras", {
      regras: [
        { kind: "WEEKLY", weekday: 1, startTime: "08:00", endTime: "12:00", slotIntervalMinutes: 30 },
        { kind: "WEEKLY", weekday: 1, startTime: "11:00", endTime: "13:00", slotIntervalMinutes: 30 },
      ],
    });
    expect(overlap.status).toBe(400);
    expect((await overlap.json()).fields["regras.1"]).toMatch(/sobreposta/);

    const res = await call("PUT", "/agendas/1/regras", {
      regras: [
        { kind: "WEEKLY", weekday: 1, startTime: "08:00", endTime: "12:00", slotIntervalMinutes: 30 },
        { kind: "DATE", date: "2026-12-24", startTime: "08:00", endTime: "10:00", slotIntervalMinutes: 15, slotCapacity: 1 },
      ],
    });
    expect(res.status).toBe(200);
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prismaMock.captacaoAgendaRegra.deleteMany).toHaveBeenCalledWith({ where: { agendaId: 1 } });
    const data = prismaMock.captacaoAgendaRegra.createMany.mock.calls[0][0].data;
    expect(data[0]).toMatchObject({ kind: "WEEKLY", weekday: 1, date: null, slotIntervalMinutes: 30 });
    expect(data[1]).toMatchObject({ kind: "DATE", weekday: null, date: new Date("2026-12-24T00:00:00Z"), slotIntervalMinutes: 15, slotCapacity: 1 });
  });

  it("PUT regras: intervalo é obrigatório e 5..720 (sem herdar da agenda)", async () => {
    for (const interval of [undefined, null, 4, 721]) {
      const res = await call("PUT", "/agendas/1/regras", {
        regras: [{ kind: "WEEKLY", weekday: 1, startTime: "08:00", endTime: "12:00", slotIntervalMinutes: interval }],
      });
      expect(res.status, String(interval)).toBe(400);
      expect((await res.json()).fields["regras.0.slotIntervalMinutes"]).toBeTruthy();
    }
    expect(prismaMock.captacaoAgendaRegra.createMany).not.toHaveBeenCalled();
  });

  it("agenda (admin) não expõe mais intervalo próprio nem textos de consentimento; a regra devolve o intervalo", async () => {
    const dto = await (await call("GET", "/agendas/1")).json();
    for (const gone of ["slotIntervalMinutes", "privacyNotice", "consentVersion", "healthConsentText", "guardianConsentText"]) {
      expect(dto, gone).not.toHaveProperty(gone);
    }
    expect(dto.regras[0].slotIntervalMinutes).toBe(30);
  });

  it("preview usa só o intervalo de cada regra (janelas com intervalos diferentes no mesmo dia)", async () => {
    const rule = (id: number, startTime: string, endTime: string, slotIntervalMinutes: number) => ({
      ...agendaRow().regras[0],
      id,
      weekday: 2, // 03/11/2026 é terça
      startTime,
      endTime,
      slotIntervalMinutes,
    });
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ regras: [rule(1, "08:00", "09:00", 30), rule(2, "10:00", "12:00", 60)] }));
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([]);
    const body = await (await call("GET", "/agendas/1/preview?from=2026-11-03&to=2026-11-03")).json();
    expect(body.days[0].slots.map((s: any) => s.time)).toEqual(["08:00", "08:30", "10:00", "11:00"]);
  });

  it("agenda sem regras não gera horários no preview", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ regras: [] }));
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([]);
    const body = await (await call("GET", "/agendas/1/preview?from=2026-11-03&to=2026-11-04")).json();
    expect(body.days).toEqual([]);
  });

  it("PUT regras vazias limpa o conjunto; agenda inexistente (lock vazio) => 404", async () => {
    expect((await call("PUT", "/agendas/1/regras", { regras: [] })).status).toBe(200);
    expect(prismaMock.captacaoAgendaRegra.createMany).not.toHaveBeenCalled();
    prismaMock.$queryRaw.mockResolvedValueOnce([]);
    expect((await call("PUT", "/agendas/1/regras", { regras: [] })).status).toBe(404);
  });

  it("PUT bloqueios: valida faixa e grava datas; vazio limpa", async () => {
    const bad = await call("PUT", "/agendas/1/bloqueios", { bloqueios: [{ date: "2026-12-25", startTime: "10:00" }] });
    expect(bad.status).toBe(400);
    expect((await bad.json()).fields["bloqueios.0.endTime"]).toBeTruthy();

    const ok = await call("PUT", "/agendas/1/bloqueios", { bloqueios: [{ date: "2026-12-25", reason: "Natal" }] });
    expect(ok.status).toBe(200);
    expect(prismaMock.captacaoBloqueio.createMany.mock.calls[0][0].data).toEqual([
      { agendaId: 1, date: new Date("2026-12-25T00:00:00Z"), startTime: null, endTime: null, reason: "Natal" },
    ]);
    expect((await call("PUT", "/agendas/1/bloqueios", { bloqueios: [] })).status).toBe(200);
    expect(prismaMock.captacaoBloqueio.createMany).toHaveBeenCalledTimes(1);
  });

  it("preview: padrão de 14 dias a partir de hoje, com ocupação; intervalo inválido 400", async () => {
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([{ slotStart: new Date("2026-11-03T12:00:00Z"), personKey: "x" }]);
    const res = await call("GET", "/agendas/1/preview");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.from).toBe("2026-11-02");
    expect(body.to).toBe("2026-11-15");
    const slot = body.days.find((d: any) => d.date === "2026-11-03").slots.find((s: any) => s.time === "09:00");
    expect(slot).toMatchObject({ booked: 1, remaining: 1 });
    expect((await call("GET", "/agendas/1/preview?from=2026-11-10&to=2026-11-01")).status).toBe(400);
  });
});

describe("questionário", () => {
  it("GET devolve rascunho, publicado (com regras por chave) e versões", async () => {
    prismaMock.captacaoQuestionario.findFirst.mockResolvedValue(null);
    prismaMock.captacaoQuestionario.findUnique.mockResolvedValue(questionarioRow());
    prismaMock.captacaoQuestionario.findMany.mockResolvedValue([{ id: 10, version: 1, status: "PUBLISHED", publishedAt: NOW }]);
    const res = await call("GET", "/agendas/1/questionario");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.draft).toBeNull();
    expect(body.published.regras).toEqual([{ perguntaKey: "peso_acima_50", operator: "EQ", value: false, description: "Peso mínimo" }]);
    expect(body.versions).toHaveLength(1);
  });

  it("PUT inválido (regra para pergunta inexistente / opções insuficientes) => 400 com fields", async () => {
    const res = await call("PUT", "/agendas/1/questionario", {
      perguntas: [{ key: "q", text: "Q", type: "SINGLE_CHOICE", opcoes: [{ value: "a", label: "A" }] }],
      regras: [{ perguntaKey: "x", operator: "EQ", value: true }],
    });
    expect(res.status).toBe(400);
    const { fields } = await res.json();
    expect(fields["perguntas.0.opcoes"]).toBeTruthy();
    expect(fields["regras.0.perguntaKey"]).toBe("Pergunta inexistente");
  });

  it("PUT sem rascunho cria nova versão (última + 1) com perguntas, opções e regras", async () => {
    prismaMock.captacaoQuestionario.findFirst
      .mockResolvedValueOnce(null) // rascunho atual
      .mockResolvedValueOnce({ version: 3 }); // última versão
    prismaMock.captacaoQuestionario.create.mockResolvedValue({ id: 20 });
    prismaMock.captacaoPergunta.create.mockResolvedValueOnce({ id: 201 }).mockResolvedValueOnce({ id: 202 });
    prismaMock.captacaoQuestionario.findUnique.mockResolvedValue(questionarioRow({ id: 20, version: 4, status: "DRAFT" }));

    const res = await call("PUT", "/agendas/1/questionario", validQuestionario);
    expect(res.status).toBe(200);
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prismaMock.captacaoQuestionario.create.mock.calls[0][0].data).toEqual({ agendaId: 1, version: 4, status: "DRAFT", title: "Triagem" });
    expect(prismaMock.captacaoPergunta.create.mock.calls[1][0].data.opcoes.create).toEqual([
      { value: "nao", label: "Não", sortOrder: 0 },
      { value: "sim", label: "Sim", sortOrder: 1 },
    ]);
    expect(prismaMock.captacaoRegraInelegibilidade.createMany.mock.calls[0][0].data).toEqual([
      { questionarioId: 20, perguntaId: 201, operator: "EQ", value: false, description: null, action: "INELIGIBLE" },
    ]);
    expect((await res.json()).status).toBe("DRAFT");
  });

  it("PUT grava a ação da regra (ALERT); sem ação fica INELIGIBLE; ação inválida => 400", async () => {
    prismaMock.captacaoQuestionario.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ version: 3 });
    prismaMock.captacaoQuestionario.create.mockResolvedValue({ id: 20 });
    prismaMock.captacaoPergunta.create.mockResolvedValueOnce({ id: 201 }).mockResolvedValueOnce({ id: 202 });
    prismaMock.captacaoQuestionario.findUnique.mockResolvedValue(questionarioRow({ id: 20, version: 4, status: "DRAFT" }));
    const body = {
      ...validQuestionario,
      regras: [
        { perguntaKey: "peso_acima_50", operator: "EQ", value: false, action: "ALERT", description: "Avaliar peso" },
        { perguntaKey: "tatuagem", operator: "EQ", value: "sim" },
      ],
    };
    expect((await call("PUT", "/agendas/1/questionario", body)).status).toBe(200);
    const data = prismaMock.captacaoRegraInelegibilidade.createMany.mock.calls[0][0].data;
    expect(data.map((d: { action: string }) => d.action)).toEqual(["ALERT", "INELIGIBLE"]);

    const bad = await call("PUT", "/agendas/1/questionario", { ...validQuestionario, regras: [{ perguntaKey: "peso_acima_50", operator: "EQ", value: false, action: "BLOQUEAR" }] });
    expect(bad.status).toBe(400);
    expect((await bad.json()).fields["regras.0.action"]).toBeTruthy();
  });

  it("PUT com rascunho existente substitui o conteúdo (publicado nunca é tocado)", async () => {
    prismaMock.captacaoQuestionario.findFirst.mockResolvedValueOnce({ id: 21 });
    prismaMock.captacaoPergunta.create.mockResolvedValue({ id: 300 });
    prismaMock.captacaoQuestionario.findUnique.mockResolvedValue(questionarioRow({ id: 21, status: "DRAFT" }));
    const res = await call("PUT", "/agendas/1/questionario", { ...validQuestionario, regras: [] });
    expect(res.status).toBe(200);
    expect(prismaMock.captacaoPergunta.deleteMany).toHaveBeenCalledWith({ where: { questionarioId: 21 } });
    expect(prismaMock.captacaoQuestionario.update).toHaveBeenCalledWith({ where: { id: 21 }, data: { title: "Triagem" } });
    expect(prismaMock.captacaoQuestionario.create).not.toHaveBeenCalled();
    expect(prismaMock.captacaoRegraInelegibilidade.createMany).not.toHaveBeenCalled();
    for (const call of prismaMock.captacaoQuestionario.update.mock.calls) expect(call[0].where.id).toBe(21);
  });

  it("PUT em corrida (índice de um rascunho por agenda) => 409", async () => {
    prismaMock.captacaoQuestionario.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    prismaMock.captacaoQuestionario.create.mockRejectedValue(Object.assign(new Error("dup"), { code: "P2002" }));
    const res = await call("PUT", "/agendas/1/questionario", validQuestionario);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("QUESTIONNAIRE_CONFLICT");
  });

  it("publicar: sem rascunho 409 NO_DRAFT; com rascunho arquiva o anterior e aponta a agenda", async () => {
    prismaMock.captacaoQuestionario.findFirst.mockResolvedValueOnce(null);
    const none = await call("POST", "/agendas/1/questionario/publicar");
    expect(none.status).toBe(409);
    expect((await none.json()).code).toBe("NO_DRAFT");

    prismaMock.captacaoQuestionario.findFirst.mockResolvedValueOnce(questionarioRow({ id: 22, version: 2, status: "DRAFT" }));
    prismaMock.captacaoQuestionario.findUnique.mockResolvedValue(questionarioRow({ id: 22, version: 2, status: "PUBLISHED" }));
    const res = await call("POST", "/agendas/1/questionario/publicar");
    expect(res.status).toBe(200);
    expect(prismaMock.captacaoQuestionario.updateMany).toHaveBeenCalledWith({ where: { agendaId: 1, status: "PUBLISHED" }, data: { status: "ARCHIVED" } });
    expect(prismaMock.captacaoQuestionario.update).toHaveBeenCalledWith({ where: { id: 22 }, data: { status: "PUBLISHED", publishedAt: NOW } });
    expect(prismaMock.captacaoAgenda.update).toHaveBeenCalledWith({ where: { id: 1 }, data: { publishedQuestionnaireId: 22 } });
    expect((await res.json()).version).toBe(2);
  });
});

describe("agendamentos", () => {
  const listRow = {
    id: 5,
    agendaId: 1,
    slotStart: new Date("2026-11-03T12:00:00Z"),
    slotDate: new Date("2026-11-03T00:00:00Z"),
    status: "AGENDADO",
    donorName: "Maria",
    donorEmail: "maria@example.com",
    donorPhone: null,
    donorCpf: "12345678909",
    createdAt: NOW,
    cancelledAt: null,
    anonymizedAt: null,
  };

  it("lista paginada sem respostas e com CPF mascarado", async () => {
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([listRow]);
    prismaMock.captacaoAgendamento.count.mockResolvedValue(1);
    const res = await call("GET", "/agendas/1/agendamentos?from=2026-11-01&to=2026-11-30&status=AGENDADO&page=2&limit=10");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ total: 1, page: 2, limit: 10 });
    expect(body.items[0].donorCpf).toBe("***.456.789-**");
    expect(body.items[0]).not.toHaveProperty("respostas");
    const args = prismaMock.captacaoAgendamento.findMany.mock.calls[0][0];
    expect(args.select.respostas).toBeUndefined();
    expect(args).toMatchObject({ skip: 10, take: 10 });
    expect(args.where).toMatchObject({ agendaId: 1, status: "AGENDADO" });
  });

  it("lista: sem filtros usa padrão (página 1, 20); só `from` filtra a partir da data; agenda inexistente 404", async () => {
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([{ ...listRow, donorCpf: null, anonymizedAt: NOW }]);
    prismaMock.captacaoAgendamento.count.mockResolvedValue(1);
    const res = await call("GET", "/agendas/1/agendamentos");
    const body = await res.json();
    expect(body.items[0]).toMatchObject({ donorCpf: null, anonymized: true });
    expect(prismaMock.captacaoAgendamento.findMany.mock.calls[0][0]).toMatchObject({ where: { agendaId: 1 }, skip: 0, take: 20 });

    await call("GET", "/agendas/1/agendamentos?from=2026-11-05");
    expect(prismaMock.captacaoAgendamento.findMany.mock.calls[1][0].where.slotDate).toEqual({ gte: new Date("2026-11-05T00:00:00Z") });
    await call("GET", "/agendas/1/agendamentos?to=2026-11-05");
    expect(prismaMock.captacaoAgendamento.findMany.mock.calls[2][0].where.slotDate).toEqual({ lte: new Date("2026-11-05T00:00:00Z") });

    prismaMock.captacaoAgenda.findUnique.mockResolvedValueOnce(null);
    expect((await call("GET", "/agendas/9/agendamentos")).status).toBe(404);
  });

  it("lista: limit acima do teto ou status inválido => 400", async () => {
    expect((await call("GET", "/agendas/1/agendamentos?limit=1000")).status).toBe(400);
    expect((await call("GET", "/agendas/1/agendamentos?status=XPTO")).status).toBe(400);
  });

  it("detalhe traz respostas; auditoria loga só ids", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue({
      ...listRow,
      donorBirthDate: null,
      consentVersion: "v1",
      consentAt: NOW,
      questionario: { id: 10, version: 1 },
      respostas: [{ id: 1, value: true, pergunta: { key: "peso_acima_50", text: "Pesa?", type: "BOOLEAN" } }],
      emails: [
        { id: 9, kind: "CONFIRMATION", status: "FAILED", attempts: 5, lastError: "EAUTH 535", nextAttemptAt: NOW, sentAt: null, createdAt: NOW },
      ],
    });
    const res = await call("GET", "/agendamentos/5");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.respostas).toEqual([{ key: "peso_acima_50", text: "Pesa?", type: "BOOLEAN", value: true }]);
    // Status do e-mail exposto (sem destinatário nem corpo: o select do include não os traz)
    expect(body.emails).toEqual([
      {
        id: 9,
        kind: "CONFIRMATION",
        status: "FAILED",
        attempts: 5,
        lastError: "EAUTH 535",
        nextAttemptAt: NOW.toISOString(),
        sentAt: null,
        createdAt: NOW.toISOString(),
      },
    ]);
    const include = prismaMock.captacaoAgendamento.findUnique.mock.calls[0][0].include;
    expect(include.emails.select).not.toHaveProperty("toEmail");
    expect(include.emails.select).not.toHaveProperty("htmlBody");
    expect(body.questionarioVersion).toBe(1);
    const logged = infoSpy.mock.calls.flat().join(" ");
    expect(logged).toContain("id=5");
    expect(logged).toContain("user=42");
    expect(logged).not.toMatch(/Maria|maria@|12345678909/);

    prismaMock.captacaoAgendamento.findUnique.mockResolvedValueOnce(null);
    expect((await call("GET", "/agendamentos/6")).status).toBe(404);
  });

  it("cancelar: AGENDADO cancela e enfileira e-mail; repetido idempotente; presença => 409; inexistente 404", async () => {
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValueOnce({ ...listRow, status: "CANCELADO" });
    const ok = await call("POST", "/agendamentos/5/cancelar");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ id: 5, status: "CANCELADO", alreadyCancelled: false });
    expect(prismaMock.captacaoEmailOutbox.create.mock.calls[0][0].data.kind).toBe("CANCELLATION");
    // LGPD: respostas apagadas e corpo da confirmação (token) limpo no cancelamento; auditoria só com ids
    expect(prismaMock.captacaoResposta.deleteMany).toHaveBeenCalledWith({ where: { agendamentoId: { in: [5] } } });
    expect(prismaMock.captacaoEmailOutbox.updateMany.mock.calls.map((c: any) => c[0])).toEqual([
      {
        where: { agendamentoId: { in: [5] }, kind: { in: ["CONFIRMATION_REQUEST", "CONFIRMATION"] }, status: "PENDING" },
        data: { status: "FAILED", lastError: "CANCELLED", updatedAt: NOW },
      },
      {
        where: {
          agendamentoId: { in: [5] },
          kind: { in: ["CONFIRMATION_REQUEST", "CONFIRMATION"] },
          OR: [{ subject: { not: null } }, { textBody: { not: null } }, { htmlBody: { not: null } }],
        },
        data: { subject: null, textBody: null, htmlBody: null, updatedAt: NOW },
      },
    ]);
    expect(prismaMock.captacaoAuditLog.createMany).toHaveBeenCalledWith({
      data: [{ empresaOperadoraId: 1, userId: 42, action: "CANCEL_APPOINTMENT", agendaId: null, agendamentoId: 5, at: NOW }],
    });

    prismaMock.captacaoAgendamento.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValueOnce({ ...listRow, status: "CANCELADO" });
    expect((await (await call("POST", "/agendamentos/5/cancelar")).json()).alreadyCancelled).toBe(true);

    prismaMock.captacaoAgendamento.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValueOnce({ ...listRow, status: "COMPARECEU" });
    expect((await call("POST", "/agendamentos/5/cancelar")).status).toBe(409);

    prismaMock.captacaoAgendamento.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValueOnce(null);
    expect((await call("POST", "/agendamentos/5/cancelar")).status).toBe(404);
    expect(prismaMock.captacaoEmailOutbox.create).toHaveBeenCalledTimes(1);
    // Só o cancelamento efetivo é auditado e limpa as respostas
    expect(prismaMock.captacaoAuditLog.createMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.captacaoResposta.deleteMany).toHaveBeenCalledTimes(1);
  });

  it("cancelar com mailer ativo: e-mail de cancelamento renderizado e disparo pós-commit", async () => {
    setTransport({ send: vi.fn(async () => {}) });
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValueOnce({
      ...listRow,
      status: "CANCELADO",
      agenda: { slug: "doacao-sangue", name: "Doação <b>", timezone: "America/Sao_Paulo", instructions: null },
    });
    prismaMock.captacaoEmailOutbox.create.mockResolvedValue({ id: 3, status: "PENDING" });
    expect((await call("POST", "/agendamentos/5/cancelar")).status).toBe(200);
    const data = prismaMock.captacaoEmailOutbox.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ kind: "CANCELLATION", status: "PENDING", toEmail: "maria@example.com" });
    expect(data.htmlBody).toContain("Doação &lt;b&gt;");
    expect(notifyEmailQueued).toHaveBeenCalledWith(3);
  });

  it("DELETE anonimiza (idempotente, auditoria só com ids); futuro ativo => 409; inexistente 404", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue({ ...listRow, status: "COMPARECEU" });
    prismaMock.$queryRaw.mockResolvedValueOnce([{ id: 5 }]);
    prismaMock.captacaoResposta.deleteMany.mockResolvedValue({ count: 2 });
    prismaMock.captacaoEmailOutbox.updateMany.mockResolvedValue({ count: 1 });
    const ok = await call("DELETE", "/agendamentos/5");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ id: 5, anonymized: true, alreadyAnonymized: false });
    expect(prismaMock.captacaoResposta.deleteMany).toHaveBeenCalledWith({ where: { agendamentoId: { in: [5] } } });
    const logged = infoSpy.mock.calls.flat().join(" ");
    expect(logged).toContain("id=5 anonimizado por user=42");
    expect(logged).not.toMatch(/Maria|maria@/);

    prismaMock.$queryRaw.mockResolvedValueOnce([]);
    expect(await (await call("DELETE", "/agendamentos/5")).json()).toEqual({ id: 5, anonymized: true, alreadyAnonymized: true });

    prismaMock.captacaoAgendamento.findUnique.mockResolvedValueOnce(listRow); // AGENDADO em 03/11; agora é 02/11
    const future = await call("DELETE", "/agendamentos/5");
    expect(future.status).toBe(409);
    expect((await future.json()).code).toBe("CANCEL_FIRST");

    prismaMock.captacaoAgendamento.findUnique.mockResolvedValueOnce(null);
    expect((await call("DELETE", "/agendamentos/5")).status).toBe(404);
    expect((await call("DELETE", "/agendamentos/abc")).status).toBe(400);
  });

  it("PATCH status: presença ok; cancelado 409; inexistente 404; inválido 400", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValueOnce({ ...listRow, agenda: { timezone: "America/Sao_Paulo", unitId: 1, serviceId: 2 } });
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.service.findUnique.mockResolvedValue({ id: 2, prefix: "D", name: "Doação", isActive: true });
    prismaMock.ticket.count.mockResolvedValue(0);
    prismaMock.ticket.create.mockImplementation(async ({ data }: any) => ({ id: 77, ...data }));
    const ok = await call("PATCH", "/agendamentos/5/status", { status: "COMPARECEU" });
    expect(ok.status).toBe(200);
    expect(prismaMock.captacaoAgendamento.updateMany.mock.calls[0][0]).toEqual({
      where: { id: 5, status: { in: ["AGENDADO", "COMPARECEU", "FALTOU"] } },
      data: { status: "COMPARECEU" },
    });
    // Gestão corrige qualquer data (listRow é de 03/11, hoje é 02/11) e a auditoria leva o agendaId
    expect(prismaMock.captacaoAuditLog.createMany.mock.calls.at(-1)![0].data).toEqual([
      { empresaOperadoraId: 1, userId: 42, action: "SET_ATTENDANCE", agendaId: 1, agendamentoId: 5, details: { ticketId: 77 }, at: NOW },
    ]);

    prismaMock.captacaoAgendamento.findUnique.mockResolvedValueOnce({ ...listRow, status: "CANCELADO" });
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValueOnce({ count: 0 });
    const cancelled = await call("PATCH", "/agendamentos/5/status", { status: "FALTOU" });
    expect(cancelled.status).toBe(409);
    expect((await cancelled.json()).code).toBe("INVALID_TRANSITION");

    prismaMock.captacaoAgendamento.findUnique.mockResolvedValueOnce(null);
    expect((await call("PATCH", "/agendamentos/5/status", { status: "FALTOU" })).status).toBe(404);

    const bad = await call("PATCH", "/agendamentos/5/status", { status: "CANCELADO" });
    expect(bad.status).toBe(400);
    expect((await bad.json()).fields.status).toBeTruthy();
  });

  it("erro inesperado: 500 genérico sem a mensagem interna", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockRejectedValue(
      Object.assign(new Error("Invalid `findUnique` donorEmail maria@example.com"), { name: "PrismaClientValidationError" }),
    );
    const res = await call("GET", "/agendamentos/5");
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("maria@example.com");
  });
});

describe("e-mails: POST /emails/:id/reenviar", () => {
  beforeEach(() => setTransport({ send: vi.fn(async () => {}) }));

  it("FAILED com conteúdo -> PENDING (tentativas zeradas) e disparo imediato", async () => {
    prismaMock.captacaoEmailOutbox.updateMany.mockResolvedValue({ count: 1 });
    const res = await call("POST", "/emails/9/reenviar");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: 9, status: "PENDING" });
    const arg = prismaMock.captacaoEmailOutbox.updateMany.mock.calls[0][0];
    expect(arg.where).toEqual({ id: 9, status: "FAILED", toEmail: { not: null }, htmlBody: { not: null } });
    expect(arg.data).toMatchObject({ status: "PENDING", attempts: 0, lastError: null });
    expect(notifyEmailQueued).toHaveBeenCalledWith(9);
  });

  it("inexistente 404; não-FAILED 409 INVALID_TRANSITION; conteúdo apagado 409 EMAIL_CONTENT_EXPIRED", async () => {
    prismaMock.captacaoEmailOutbox.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.captacaoEmailOutbox.findUnique.mockResolvedValueOnce(null);
    expect((await call("POST", "/emails/9/reenviar")).status).toBe(404);

    prismaMock.captacaoEmailOutbox.findUnique.mockResolvedValueOnce({ id: 9, status: "SENT" });
    const sent = await call("POST", "/emails/9/reenviar");
    expect(sent.status).toBe(409);
    expect((await sent.json()).code).toBe("INVALID_TRANSITION");

    prismaMock.captacaoEmailOutbox.findUnique.mockResolvedValueOnce({ id: 9, status: "FAILED" });
    const expired = await call("POST", "/emails/9/reenviar");
    expect(expired.status).toBe(409);
    expect((await expired.json()).code).toBe("EMAIL_CONTENT_EXPIRED");
    expect(notifyEmailQueued).not.toHaveBeenCalled();
  });

  it("mailer desabilitado: 503 sem tocar no outbox; id inválido 400", async () => {
    setTransport(null);
    const res = await call("POST", "/emails/9/reenviar");
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("MAILER_DISABLED");
    expect(prismaMock.captacaoEmailOutbox.updateMany).not.toHaveBeenCalled();
    expect((await call("POST", "/emails/x/reenviar")).status).toBe(400);
  });
});
