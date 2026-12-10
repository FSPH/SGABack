import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { createPrismaMock, setGlobalConsent } from "../../../../test/prismaMock.ts";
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

// Decisões A–C: confirmação por e-mail (double opt-in), faixa etária por agenda e consentimentos
// específicos (dados de saúde, responsável legal).
let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", async () => ({
  db: () => prismaMock,
  dbUnscoped: (await import("../../../../test/publicTenantFake.ts")).dbUnscopedFake,
}));
const notifyEmailQueued = vi.fn();
vi.mock("../../infra/emailWorker.ts", () => ({ notifyEmailQueued: (id: unknown) => notifyEmailQueued(id) }));

const captacaoPublic = (await import("./captacaoPublic.ts")).default;
const { resetPublicRateLimits } = await import("./captacaoPublic.ts");
const { errorHandler } = await import("../../../../platform/http/errorHandler.ts");
const { generateToken, hashToken } = await import("../../infra/captacaoToken.ts");
const { noticeSha256 } = await import("../../application/captacaoConsent.ts");
const { setTransport } = await import("../../../../platform/mail/mailer.ts");
const { checkAge } = await import("../../application/captacaoBooking.ts");

const MOUNT = "/api/public/captacao";
/** Rotas por empresa: slug da empresa no caminho (a empresa Padrão, id 1, no resolver de teste). */
const BASE = `${MOUNT}/e/padrao`;
const MINUTE = 60_000;
let ipSeq = 0;
let ip = "";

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

const book = (body: unknown = appointmentBody()) => request("POST", "/agendas/doacao-sangue/agendamentos", body);
const donor = (extra: Record<string, unknown> = {}) => ({ name: "Maria Silva", email: "maria@example.com", ...extra });

function appointmentRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 5,
    agendaId: 1,
    status: "PENDENTE_CONFIRMACAO",
    confirmExpiresAt: new Date(NOW.getTime() + 10 * MINUTE),
    slotStart: new Date(SLOT),
    slotDate: new Date("2026-11-03T00:00:00Z"),
    donorName: "Maria Silva",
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
  ip = `10.3.0.${++ipSeq}`;
  process.env.CAPTACAO_PEPPER = PEPPER;
  process.env.TRUST_PROXY = "true";
  process.env.CAPTACAO_PUBLIC_BASE_URL = "https://site.example/agendamento/{token}";
  setTransport({ send: vi.fn(async () => {}) });
  notifyEmailQueued.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});

  prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow());
  prismaMock.captacaoQuestionario.findUnique.mockResolvedValue(questionarioRow());
  prismaMock.$queryRaw.mockResolvedValue([{ id: 1 }]);
  prismaMock.captacaoAgendamento.findMany.mockResolvedValue([]);
  prismaMock.captacaoAgendamento.create.mockImplementation(async ({ data }: any) => ({ id: 5, ...data }));
  prismaMock.captacaoEmailOutbox.create.mockResolvedValue({ id: 7, status: "PENDING", lastError: null });
  prismaMock.captacaoResposta.deleteMany.mockResolvedValue({ count: 0 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete process.env.TRUST_PROXY;
  delete process.env.CAPTACAO_PUBLIC_BASE_URL;
  setTransport(undefined);
});

describe("POST /agendamentos/:token/confirmar (double opt-in)", () => {
  const token = generateToken();
  const confirm = () => request("POST", `/agendamentos/${token}/confirmar`, {});

  it("pendente no prazo -> AGENDADO; pedido de confirmação perde o corpo; CONFIRMATION com instruções e link", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(appointmentRow());
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValueOnce({ count: 1 });
    const res = await confirm();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ alreadyConfirmed: false, emailStatus: "PENDING" });
    expect(body.appointment).toMatchObject({ status: "AGENDADO", confirmable: false, cancelable: true, confirmExpiresAt: null });

    expect(prismaMock.captacaoAgendamento.findUnique.mock.calls[0][0].where).toEqual({ tokenHash: hashToken(token) });
    // Condicional: só confirma pendente ainda no prazo (concorre com a expiração)
    expect(prismaMock.captacaoAgendamento.updateMany.mock.calls[0][0]).toEqual({
      where: { id: 5, status: "PENDENTE_CONFIRMACAO", confirmExpiresAt: { gt: NOW } },
      data: { status: "AGENDADO", confirmedAt: NOW },
    });
    expect(prismaMock.captacaoEmailOutbox.updateMany.mock.calls[0][0].where).toEqual({
      agendamentoId: { in: [5] },
      kind: { in: ["CONFIRMATION_REQUEST"] },
      status: "PENDING",
    });
    const outbox = prismaMock.captacaoEmailOutbox.create.mock.calls[0][0].data;
    expect(outbox).toMatchObject({ kind: "CONFIRMATION", status: "PENDING", agendamentoId: 5, toEmail: "maria@example.com" });
    expect(outbox.subject).toBe("Agendamento confirmado - Doação de sangue");
    expect(outbox.textBody).toContain("Traga documento");
    expect(outbox.textBody).toContain(`https://site.example/agendamento/${token}`);
    expect(notifyEmailQueued).toHaveBeenCalledWith(7);
  });

  it("pendente confirma MESMO depois de o consentimento global mudar (nunca reavalia/exige a versão corrente)", async () => {
    // O titular aceitou G-1; o admin publicou G-2 (ou esvaziou o global) antes do clique no e-mail.
    setGlobalConsent(prismaMock, null);
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(appointmentRow({ consentVersion: "G-1", consentSource: "GLOBAL" }));
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValueOnce({ count: 1 });
    const res = await confirm();
    expect(res.status).toBe(200);
    expect((await res.json()).appointment).toMatchObject({ status: "AGENDADO" });
    expect(prismaMock.captacaoGlobalConsentVersion.findMany).not.toHaveBeenCalled();
    expect(prismaMock.lockLog).toEqual([]);
  });

  it("idempotente: já confirmado (ou com presença) => 200 sem novo e-mail", async () => {
    for (const status of ["AGENDADO", "COMPARECEU"]) {
      prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(appointmentRow({ status, confirmExpiresAt: null }));
      const res = await confirm();
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ alreadyConfirmed: true, emailStatus: null, appointment: { status } });
    }
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it("prazo vencido => 410 CONFIRMATION_EXPIRED e a expiração é aplicada na hora (vaga liberada)", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(appointmentRow({ confirmExpiresAt: new Date(NOW.getTime() - 1) }));
    const res = await confirm();
    expect(res.status).toBe(410);
    expect((await res.json()).code).toBe("CONFIRMATION_EXPIRED");
    expect(prismaMock.captacaoAgendamento.updateMany.mock.calls[0][0]).toEqual({
      where: { agendaId: 1, status: "PENDENTE_CONFIRMACAO", confirmExpiresAt: { lte: NOW } },
      data: { status: "EXPIRADO" },
    });
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();

    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(appointmentRow({ status: "EXPIRADO" }));
    expect((await confirm()).status).toBe(410);
  });

  it("cancelado => 409 NOT_CONFIRMABLE; token inválido/anonimizado => 404 genérico", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(appointmentRow({ status: "CANCELADO" }));
    const res = await confirm();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("NOT_CONFIRMABLE");

    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(appointmentRow({ anonymizedAt: NOW }));
    expect((await confirm()).status).toBe(404);
    expect((await request("POST", "/agendamentos/abc/confirmar", {})).status).toBe(404);
  });

  it("corrida: outra confirmação venceu => 200 idempotente; expiração/cancelamento venceu => 410/409", async () => {
    prismaMock.captacaoAgendamento.findUnique
      .mockResolvedValueOnce(appointmentRow())
      .mockResolvedValueOnce(appointmentRow({ status: "AGENDADO" }))
      .mockResolvedValueOnce(appointmentRow())
      .mockResolvedValueOnce(appointmentRow({ status: "EXPIRADO" }))
      .mockResolvedValueOnce(appointmentRow())
      .mockResolvedValueOnce(appointmentRow({ status: "CANCELADO" }));
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValue({ count: 0 });
    const won = await confirm();
    expect(won.status).toBe(200);
    expect((await won.json()).alreadyConfirmed).toBe(true);
    expect((await confirm()).status).toBe(410);
    expect((await confirm()).status).toBe(409);
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
    expect(notifyEmailQueued).not.toHaveBeenCalled();
  });

  it("teto por destinatário na confirmação: confirma mesmo assim, e-mail SKIPPED", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(appointmentRow());
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.captacaoEmailOutbox.count.mockResolvedValue(5);
    prismaMock.captacaoEmailOutbox.create.mockResolvedValue({ id: 8, status: "SKIPPED", lastError: "RECIPIENT_CAP" });
    const res = await confirm();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ alreadyConfirmed: false, emailStatus: "SKIPPED", appointment: { status: "AGENDADO" } });
    expect(notifyEmailQueued).toHaveBeenCalledWith(null);
  });
});

describe("consulta / cancelamento / exclusão por token em pendente", () => {
  const token = generateToken();

  it("GET mostra pendente com prazo; pendente vencido (antes da varredura) já aparece EXPIRADO", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(appointmentRow());
    const ok = await (await request("GET", `/agendamentos/${token}`)).json();
    expect(ok).toMatchObject({ status: "PENDENTE_CONFIRMACAO", confirmable: true, cancelable: true });
    expect(ok.confirmExpiresAt).toBe(new Date(NOW.getTime() + 10 * MINUTE).toISOString());

    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(appointmentRow({ confirmExpiresAt: new Date(NOW.getTime() - 1) }));
    const expired = await (await request("GET", `/agendamentos/${token}`)).json();
    expect(expired).toMatchObject({ status: "EXPIRADO", confirmable: false, cancelable: false, confirmExpiresAt: null });
  });

  it("cancelar pendente: CANCELADO, sem e-mail de cancelamento (endereço não verificado)", async () => {
    prismaMock.captacaoAgendamento.findUnique
      .mockResolvedValueOnce(appointmentRow())
      .mockResolvedValueOnce(appointmentRow({ status: "CANCELADO" }));
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    const res = await request("POST", `/agendamentos/${token}/cancelar`, {});
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe("CANCELADO");
    // 1º tenta AGENDADO; 2º o pendente ainda no prazo
    expect(prismaMock.captacaoAgendamento.updateMany.mock.calls[1][0].where).toEqual({
      id: 5,
      status: "PENDENTE_CONFIRMACAO",
      confirmExpiresAt: { gt: NOW },
      slotStart: { gt: NOW },
    });
    expect(prismaMock.captacaoResposta.deleteMany).toHaveBeenCalled();
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
    expect(notifyEmailQueued).toHaveBeenCalledWith(null);
  });

  it("cancelar pendente vencido => 409 NOT_CANCELLABLE", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(appointmentRow({ confirmExpiresAt: new Date(NOW.getTime() - 1) }));
    const res = await request("POST", `/agendamentos/${token}/cancelar`, {});
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("NOT_CANCELLABLE");
  });

  it("excluir pendente: cancela (sem e-mail) e anonimiza", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(appointmentRow());
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    prismaMock.$queryRaw.mockResolvedValue([{ id: 5 }]);
    const res = await request("POST", `/agendamentos/${token}/excluir`, {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAuditLog.createMany).toHaveBeenCalled();
  });
});

describe("faixa etária por agenda (idade no dia do horário, fuso da agenda)", () => {
  const ranged = (overrides: Record<string, unknown> = {}) => agendaRow({ minAge: 18, maxAge: 69, requiredFields: {}, ...overrides });

  it("com limite, a data de nascimento vira REQUIRED (mesmo configurada como não pedida)", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(ranged());
    const res = await book(appointmentBody({ donor: donor() }));
    expect(res.status).toBe(400);
    expect((await res.json()).fields["donor.birthDate"]).toBeTruthy();
  });

  it("fora da faixa => 422 INELIGIBLE genérico e nada persistido", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(ranged());
    for (const birthDate of ["1956-11-02", "2010-01-01"]) {
      const res = await book(appointmentBody({ donor: donor({ birthDate }) }));
      expect(res.status).toBe(422);
      const body = await res.json();
      expect(body.code).toBe("INELIGIBLE");
      expect(JSON.stringify(body)).not.toMatch(/\bidade\b|\b69\b|\b18\b/i);
    }
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
  });

  it("dentro da faixa => 201 com a data de nascimento gravada; 69 anos completos ainda pode", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(ranged());
    const res = await book(appointmentBody({ donor: donor({ birthDate: "1957-11-03" }) }));
    expect(res.status).toBe(201);
    expect(prismaMock.captacaoAgendamento.create.mock.calls[0][0].data).toMatchObject({
      donorBirthDate: new Date("1957-11-03T00:00:00Z"),
      guardianConsentAt: null,
    });
  });

  it("checkAge usa o dia LOCAL do horário: 23:30 em SP de 02/11 ainda é véspera do aniversário de 18", () => {
    const agenda = { timezone: "America/Sao_Paulo", minAge: 18, maxAge: null, acceptsMinors: false };
    // 2026-11-03T02:30Z = 02/11 23:30 em São Paulo
    expect(checkAge(agenda, "2008-11-03", new Date("2026-11-03T02:30:00Z"), undefined)).toEqual({ ok: false, reason: "INELIGIBLE" });
    expect(checkAge(agenda, "2008-11-03", new Date("2026-11-03T03:30:00Z"), undefined)).toEqual({ ok: true, guardianConsent: false });
    // Sem política de idade: não checa nada
    expect(checkAge({ timezone: "UTC" }, undefined, new Date(SLOT), undefined)).toEqual({ ok: true, guardianConsent: false });
    // Só maxAge e sem aceitar menores: mínimo efetivo 18
    expect(checkAge({ timezone: "UTC", maxAge: 60 }, "2010-01-01", new Date(SLOT), true)).toEqual({ ok: false, reason: "INELIGIBLE" });
    // Data inconsistente com a política: fail closed
    expect(checkAge(agenda, undefined, new Date(SLOT), undefined)).toEqual({ ok: false, reason: "INELIGIBLE" });
  });
});

describe("menores de 18 com autorização do responsável", () => {
  const minors = (overrides: Record<string, unknown> = {}) =>
    agendaRow({ minAge: 16, maxAge: 69, ...overrides });

  it("menor sem guardianConsent => 400 fields.guardianConsent, nada gravado", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(minors());
    const res = await book(appointmentBody({ donor: donor({ birthDate: "2009-06-01" }) }));
    expect(res.status).toBe(400);
    expect((await res.json()).fields.guardianConsent).toMatch(/responsável/);
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
  });

  it("menor com guardianConsent: true => 201 com guardian_consent_at e sha256 do texto", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(minors());
    const res = await book(appointmentBody({ donor: donor({ birthDate: "2009-06-01" }), guardianConsent: true }));
    expect(res.status).toBe(201);
    expect(prismaMock.captacaoAgendamento.create.mock.calls[0][0].data).toMatchObject({
      guardianConsentAt: NOW,
      guardianConsentSha256: noticeSha256(GUARDIAN_CONSENT_TEXT),
    });
  });

  it("adulto em agenda que aceita menores: guardianConsent ignorado (não grava)", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(minors({ acceptsMinors: true, minAge: null }));
    const res = await book(appointmentBody({ donor: donor({ birthDate: "1990-01-01" }), guardianConsent: true }));
    expect(res.status).toBe(201);
    expect(prismaMock.captacaoAgendamento.create.mock.calls[0][0].data.guardianConsentAt).toBeNull();
  });

  it("agenda ACTIVE que aceita menores com global SEM autorização do responsável => 404 no público", async () => {
    setGlobalConsent(prismaMock, { PRIVACY: PRIVACY_NOTICE, HEALTH: HEALTH_CONSENT_TEXT });
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(minors());
    expect((await request("GET", "/agendas/doacao-sangue")).status).toBe(404);
  });
});

describe("GET /agendas/:slug: o que o site precisa para idade e consentimentos", () => {
  it("com questionário: requiresHealthConsent + texto; sem política de idade: limites nulos", async () => {
    const body = await (await request("GET", "/agendas/doacao-sangue")).json();
    expect(body).toMatchObject({
      requiresHealthConsent: true,
      healthConsentText: HEALTH_CONSENT_TEXT,
      minAge: null,
      maxAge: null,
      acceptsMinors: false,
      guardianConsentText: null,
      confirmTtlMinutes: 30,
    });
  });

  it("faixa efetiva e menores: minAge/maxAge, acceptsMinors, texto do responsável e birthDate REQUIRED", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(
      agendaRow({ minAge: 16, maxAge: 69, requiredFields: { birthDate: "OPTIONAL" } }),
    );
    const body = await (await request("GET", "/agendas/doacao-sangue")).json();
    expect(body).toMatchObject({ minAge: 16, maxAge: 69, acceptsMinors: true, guardianConsentText: GUARDIAN_CONSENT_TEXT });
    expect(body.fields.birthDate).toBe("REQUIRED");

    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ maxAge: 60, publishedQuestionnaireId: null }));
    const adultsOnly = await (await request("GET", "/agendas/doacao-sangue")).json();
    expect(adultsOnly).toMatchObject({ minAge: 18, maxAge: 60, acceptsMinors: false, requiresHealthConsent: false, healthConsentText: null });
  });

  it("agenda ACTIVE com questionário e global SEM consentimento de saúde (ou em branco) => 404", async () => {
    setGlobalConsent(prismaMock, { PRIVACY: PRIVACY_NOTICE, HEALTH: "  ", GUARDIAN: GUARDIAN_CONSENT_TEXT });
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow());
    expect((await request("GET", "/agendas/doacao-sangue")).status).toBe(404);
  });
});

describe("textos de e-mail personalizados por agenda", () => {
  const token = generateToken();
  const custom = {
    confirmRequestSubject: "Falta pouco: {agenda}",
    confirmRequestBody: "Confirme {agenda} ({data_hora}) até {prazo}: {link}",
    confirmedSubject: "{nome}, agendado!",
    confirmedBody: "Olá {nome}! Te esperamos em {agenda}.",
  };

  it("pedido (A) com texto custom vai para o outbox: sem nome do doador e sem instruções", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow(custom));
    const res = await book();
    expect(res.status).toBe(201);
    const outbox = prismaMock.captacaoEmailOutbox.create.mock.calls[0][0].data;
    expect(outbox).toMatchObject({ kind: "CONFIRMATION_REQUEST", subject: "Falta pouco: Doação de sangue" });
    expect(outbox.textBody).toContain("Confirme Doação de sangue (");
    expect(outbox.textBody).toMatch(/até .*: https:\/\/site\.example\/agendamento\//);
    expect(outbox.textBody).toContain("ignore esta mensagem");
    expect(outbox.textBody).not.toMatch(/Maria|Traga documento/);
  });

  it("agenda sem textos custom: pedido padrão (regressão)", async () => {
    const res = await book();
    expect(res.status).toBe(201);
    expect(prismaMock.captacaoEmailOutbox.create.mock.calls[0][0].data.subject).toBe("Confirme seu agendamento - Doação de sangue");
  });

  it("confirmByToken busca os textos B via agendaRefSelect e renderiza o CONFIRMATION custom", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(
      appointmentRow({ agenda: { slug: "doacao-sangue", name: "Doação de sangue", timezone: "America/Sao_Paulo", instructions: "Traga documento", confirmedSubject: custom.confirmedSubject, confirmedBody: custom.confirmedBody } }),
    );
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValueOnce({ count: 1 });
    const res = await request("POST", `/agendamentos/${token}/confirmar`, {});
    expect(res.status).toBe(200);

    const select = prismaMock.captacaoAgendamento.findUnique.mock.calls[0][0].include.agenda.select;
    expect(select).toMatchObject({ confirmedSubject: true, confirmedBody: true });
    // os pedidos (A) não são necessários na confirmação
    expect(select.confirmRequestBody).toBeUndefined();

    const outbox = prismaMock.captacaoEmailOutbox.create.mock.calls[0][0].data;
    expect(outbox.subject).toBe("Maria, agendado!");
    expect(outbox.textBody.startsWith("Olá Maria! Te esperamos em Doação de sangue.")).toBe(true);
    expect(outbox.textBody).toContain("Instruções:\nTraga documento");
    expect(outbox.textBody).toContain(`https://site.example/agendamento/${token}`);
    // o corpo público da confirmação não expõe os textos
    expect(JSON.stringify(await res.json())).not.toContain("Te esperamos");
  });
});
