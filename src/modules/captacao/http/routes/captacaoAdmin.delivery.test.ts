import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { createPrismaMock } from "../../../../test/prismaMock.ts";
import { NOW, POLICY, agendaRow } from "../../../../test/captacaoFixtures.ts";

// Admin: política de e-mail do doador por agenda (donorEmailMode / confirmationMode). Auth simulada aqui.
let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));
vi.mock("../../../../platform/auth/authMiddleware.ts", () => ({
  default: async (c: any, next: any) => {
    c.set("user", { id: 42 });
    await next();
  },
}));
vi.mock("../../../../platform/auth/requireAdmin.ts", () => ({
  default: async (_c: any, next: any) => next(),
}));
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

const validAgenda = { slug: "doacao-sangue", name: "Doação de sangue", unitId: 1, serviceId: 2, slotCapacity: 2 };
const auditRows = () => prismaMock.captacaoAuditLog.createMany.mock.calls.flatMap((c: any) => c[0].data);
const lastUpdate = () => prismaMock.captacaoAgenda.update.mock.calls.at(-1)[0].data;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  prismaMock = createPrismaMock();
  setTransport(null);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  prismaMock.unit.findUnique.mockResolvedValue({ id: 1, isActive: true });
  prismaMock.service.findUnique.mockResolvedValue({ id: 2, unitId: 1, isActive: true });
  prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow());
  prismaMock.captacaoAgenda.create.mockImplementation(async ({ data }: any) => ({ id: 3, ...agendaRow(), ...data }));
  prismaMock.captacaoAgenda.update.mockImplementation(async ({ data }: any) => ({ ...agendaRow(), ...data }));
  prismaMock.$queryRaw.mockResolvedValue([{ id: 1 }]);
  prismaMock.captacaoAgendamento.count.mockResolvedValue(0);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setTransport(undefined);
});

describe("criar agenda: política de e-mail", () => {
  it("sem os campos: defaults REQUIRED + EMAIL_CONFIRM (comportamento atual) e o DTO os devolve", async () => {
    const res = await call("POST", "/agendas", validAgenda);
    expect(res.status).toBe(201);
    expect(prismaMock.captacaoAgenda.create.mock.calls[0][0].data).toMatchObject({ donorEmailMode: "REQUIRED", confirmationMode: "EMAIL_CONFIRM" });
    expect(await res.json()).toMatchObject({ donorEmailMode: "REQUIRED", confirmationMode: "EMAIL_CONFIRM" });
  });

  it("OFF + EMAIL_CONFIRM (inclusive o default) é normalizado para OFF + NOTIFY_ONLY", async () => {
    const res = await call("POST", "/agendas", { ...validAgenda, donorEmailMode: "OFF", requiredFields: { cpf: "REQUIRED" } });
    expect(res.status).toBe(201);
    expect(prismaMock.captacaoAgenda.create.mock.calls[0][0].data).toMatchObject({ donorEmailMode: "OFF", confirmationMode: "NOTIFY_ONLY" });
    expect((await res.json()).confirmationMode).toBe("NOTIFY_ONLY");
  });

  it("EMAIL_CONFIRM exige e-mail REQUIRED: OPTIONAL + EMAIL_CONFIRM => 400 em confirmationMode", async () => {
    const res = await call("POST", "/agendas", { ...validAgenda, donorEmailMode: "OPTIONAL", confirmationMode: "EMAIL_CONFIRM", requiredFields: { cpf: "REQUIRED" } });
    expect(res.status).toBe(400);
    expect((await res.json()).fields.confirmationMode).toMatch(/e-mail do doador obrigatório/);
    expect(prismaMock.captacaoAgenda.create).not.toHaveBeenCalled();
  });

  it.each([["OPTIONAL"], ["OFF"]])("e-mail %s sem CPF REQUIRED => 400 em requiredFields.cpf", async (mode) => {
    for (const requiredFields of [{}, { cpf: "OPTIONAL" }]) {
      const res = await call("POST", "/agendas", { ...validAgenda, donorEmailMode: mode, confirmationMode: "NOTIFY_ONLY", requiredFields });
      expect(res.status).toBe(400);
      expect((await res.json()).fields["requiredFields.cpf"]).toMatch(/CPF/);
    }
    expect(prismaMock.captacaoAgenda.create).not.toHaveBeenCalled();
  });

  it("OPTIONAL + NOTIFY_ONLY com CPF REQUIRED => 201; valor fora do domínio => 400", async () => {
    const ok = await call("POST", "/agendas", { ...validAgenda, donorEmailMode: "OPTIONAL", confirmationMode: "NOTIFY_ONLY", requiredFields: { cpf: "REQUIRED" } });
    expect(ok.status).toBe(201);
    const bad = await call("POST", "/agendas", { ...validAgenda, donorEmailMode: "MAYBE" });
    expect(bad.status).toBe(400);
    expect((await bad.json()).fields.donorEmailMode).toBeTruthy();
  });
});

describe("atualizar agenda: política de e-mail", () => {
  it("patch sem a política não escreve, não audita e não devolve deliveryPolicyChange", async () => {
    const res = await call("PUT", "/agendas/1", { name: "Novo nome" });
    expect(res.status).toBe(200);
    expect(lastUpdate()).toEqual({ name: "Novo nome" });
    expect(auditRows()).toEqual([]);
    expect(await res.json()).not.toHaveProperty("deliveryPolicyChange");
  });

  it("estado final inválido: ligar OFF com CPF OPTIONAL atual => 400; enviando CPF REQUIRED junto => 200", async () => {
    const bad = await call("PUT", "/agendas/1", { donorEmailMode: "OFF" });
    expect(bad.status).toBe(400);
    expect((await bad.json()).fields["requiredFields.cpf"]).toBeTruthy();
    expect(prismaMock.captacaoAgenda.update).not.toHaveBeenCalled();

    const ok = await call("PUT", "/agendas/1", { donorEmailMode: "OFF", requiredFields: { cpf: "REQUIRED" } });
    expect(ok.status).toBe(200);
    expect(lastUpdate()).toMatchObject({ donorEmailMode: "OFF", confirmationMode: "NOTIFY_ONLY", requiredFields: { cpf: "REQUIRED" } });
  });

  it("EMAIL_CONFIRM no patch contra e-mail OPTIONAL atual => 400 em confirmationMode", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ ...POLICY.notifyOptional, requiredFields: { cpf: "REQUIRED" } }));
    const res = await call("PUT", "/agendas/1", { confirmationMode: "EMAIL_CONFIRM" });
    expect(res.status).toBe(400);
    expect((await res.json()).fields.confirmationMode).toBeTruthy();
  });

  it("mudança de política é auditada (só modos e contagem, sem texto) e informa os pendentes", async () => {
    prismaMock.captacaoAgendamento.count.mockResolvedValue(3);
    const res = await call("PUT", "/agendas/1", { confirmationMode: "NOTIFY_ONLY" });
    expect(res.status).toBe(200);
    expect(lastUpdate()).toEqual({ donorEmailMode: "REQUIRED", confirmationMode: "NOTIFY_ONLY" });
    const body = await res.json();
    expect(body.confirmationMode).toBe("NOTIFY_ONLY");
    expect(body.deliveryPolicyChange).toEqual({
      from: { donorEmailMode: "REQUIRED", confirmationMode: "EMAIL_CONFIRM" },
      to: { donorEmailMode: "REQUIRED", confirmationMode: "NOTIFY_ONLY" },
      pendingConfirmations: 3,
    });
    expect(prismaMock.captacaoAgendamento.count.mock.calls[0][0].where).toMatchObject({ agendaId: 1, status: "PENDENTE_CONFIRMACAO", confirmExpiresAt: { gt: NOW } });
    expect(auditRows()).toEqual([
      expect.objectContaining({ action: "UPDATE_DELIVERY_POLICY", userId: 42, agendaId: 1, agendamentoId: null, details: body.deliveryPolicyChange }),
    ]);
  });

  it("repetir o mesmo valor atual não conta como mudança", async () => {
    const res = await call("PUT", "/agendas/1", { donorEmailMode: "REQUIRED", confirmationMode: "EMAIL_CONFIRM" });
    expect(res.status).toBe(200);
    expect(lastUpdate()).toEqual({});
    expect(auditRows()).toEqual([]);
  });
});

describe("agendamentos sem e-mail na gestão", () => {
  it("reenvio de e-mail de agendamento sem e-mail do doador => 409 NO_DONOR_EMAIL; anonimizado segue EMAIL_CONTENT_EXPIRED", async () => {
    setTransport({ send: vi.fn(async () => {}) });
    prismaMock.captacaoEmailOutbox.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.captacaoEmailOutbox.findUnique.mockResolvedValueOnce({ id: 9, status: "FAILED", agendamentoId: 5, agendamento: { donorEmail: null, anonymizedAt: null } });
    const res = await call("POST", "/emails/9/reenviar");
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("NO_DONOR_EMAIL");

    prismaMock.captacaoEmailOutbox.findUnique.mockResolvedValueOnce({ id: 9, status: "FAILED", agendamentoId: 5, agendamento: { donorEmail: null, anonymizedAt: NOW } });
    expect((await (await call("POST", "/emails/9/reenviar")).json()).code).toBe("EMAIL_CONTENT_EXPIRED");
  });

  it("lista do dia e check-in funcionam com donor_email nulo (a lista do dia nunca devolve e-mail)", async () => {
    const dayRow = {
      id: 5,
      agendaId: 1,
      slotStart: new Date("2026-11-02T12:00:00Z"),
      slotDate: new Date("2026-11-02T00:00:00Z"),
      status: "AGENDADO",
      donorName: "Maria Silva",
      donorCpf: "52998224725",
      createdAt: NOW,
      confirmExpiresAt: null,
      confirmedAt: NOW,
      cancelledAt: null,
      anonymizedAt: null,
      agenda: { name: "Doação de sangue", unitId: 1, serviceId: 2, timezone: "America/Sao_Paulo" },
    };
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([dayRow]);
    prismaMock.captacaoAgendamento.count.mockResolvedValue(1);
    const list = await call("GET", "/agendamentos");
    expect(list.status).toBe(200);
    const [item] = (await list.json()).items;
    expect(item).toMatchObject({ id: 5, donorName: "Maria Silva", donorCpf: "***.982.247-**", status: "AGENDADO" });
    expect(item).not.toHaveProperty("donorEmail");

    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue({ ...dayRow, donorEmail: null, agenda: { slug: "x", name: "x", timezone: "America/Sao_Paulo", instructions: null } });
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.service.findUnique.mockResolvedValue({ id: 2, prefix: "D", name: "Doação", isActive: true });
    prismaMock.ticket.count.mockResolvedValue(0);
    prismaMock.ticket.create.mockImplementation(async ({ data }: any) => ({ id: 77, ...data }));
    const checkIn = await call("PATCH", "/agendamentos/5/status", { status: "COMPARECEU" });
    expect(checkIn.status).toBe(200);
    expect(await checkIn.json()).toEqual({
      id: 5,
      status: "COMPARECEU",
      ticket: { id: 77, ticketNumber: "D001P", isPriority: true, priorityType: "scheduled", serviceName: "Doação" },
    });
  });
});

describe("agenda: textos de e-mail personalizados", () => {
  const texts = {
    confirmRequestSubject: "Confirme {agenda}",
    confirmRequestBody: "Prazo {prazo}: {link}",
    confirmedSubject: "{nome}, tudo certo",
    confirmedBody: "Olá {nome}! {agenda} em {data_hora}. {link}",
  };

  it("criar: grava os 4 textos (trim) e o DTO os devolve", async () => {
    const res = await call("POST", "/agendas", { ...validAgenda, ...texts, confirmedSubject: "  {nome}, tudo certo  " });
    expect(res.status).toBe(201);
    expect(prismaMock.captacaoAgenda.create.mock.calls[0][0].data).toMatchObject(texts);
    expect(await res.json()).toMatchObject(texts);
  });

  it("criar: vazio/branco/null viram null; ausentes não são gravados", async () => {
    const res = await call("POST", "/agendas", { ...validAgenda, confirmRequestSubject: "", confirmRequestBody: "   ", confirmedSubject: null });
    expect(res.status).toBe(201);
    const data = prismaMock.captacaoAgenda.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ confirmRequestSubject: null, confirmRequestBody: null, confirmedSubject: null });
    expect(data.confirmedBody).toBeUndefined();
    expect(await res.json()).toMatchObject({ confirmRequestSubject: null, confirmedBody: null });
  });

  it("criar: variável fora do conjunto, CRLF no assunto e excesso de tamanho => 400 por campo, nada gravado", async () => {
    const res = await call("POST", "/agendas", {
      ...validAgenda,
      confirmRequestBody: "Oi {nome}",
      confirmedBody: "Prazo {prazo}",
      confirmRequestSubject: "a\r\nBcc: x@y",
    });
    expect(res.status).toBe(400);
    expect(Object.keys((await res.json()).fields).sort()).toEqual(["confirmRequestBody", "confirmRequestSubject", "confirmedBody"]);
    const long = await call("POST", "/agendas", { ...validAgenda, confirmedSubject: "a".repeat(151) });
    expect(long.status).toBe(400);
    expect(Object.keys((await long.json()).fields)).toEqual(["confirmedSubject"]);
    expect(prismaMock.captacaoAgenda.create).not.toHaveBeenCalled();
  });

  it("atualizar: grava só os campos enviados; vazio limpa (null); patch sem eles não os toca", async () => {
    const ok = await call("PUT", "/agendas/1", { confirmedBody: "Olá {nome}", confirmRequestBody: "  " });
    expect(ok.status).toBe(200);
    expect(lastUpdate()).toEqual({ confirmedBody: "Olá {nome}", confirmRequestBody: null });
    expect(await ok.json()).toMatchObject({ confirmedBody: "Olá {nome}", confirmRequestBody: null });

    await call("PUT", "/agendas/1", { name: "Outro" });
    expect(lastUpdate()).toEqual({ name: "Outro" });
  });

  it("atualizar: variável inválida => 400 e nada é gravado", async () => {
    const res = await call("PUT", "/agendas/1", { confirmRequestSubject: "{nome}" });
    expect(res.status).toBe(400);
    expect((await res.json()).fields.confirmRequestSubject).toContain("{nome}");
    expect(prismaMock.captacaoAgenda.update).not.toHaveBeenCalled();
  });
});
