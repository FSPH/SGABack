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
  globalConsentRows,
  questionarioRow,
  sha256Hex,
} from "../../../../test/captacaoFixtures.ts";

// Correções LGPD/segurança nas rotas públicas: aviso obrigatório, prova de consentimento, nome restrito,
// teto por IP, teto de e-mail por destinatário e exclusão pelo titular.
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
const { generateToken, hashToken, createCaptacaoHasher } = await import("../../infra/captacaoToken.ts");
const { noticeSha256 } = await import("../../application/captacaoConsent.ts");
const { setTransport } = await import("../../../../platform/mail/mailer.ts");

const MOUNT = "/api/public/captacao";
/** Rotas por empresa: slug da empresa no caminho (a empresa Padrão, id 1, no resolver de teste). */
const BASE = `${MOUNT}/e/padrao`;
let ipSeq = 0;
let ip = "";
const hasher = createCaptacaoHasher(PEPPER);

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

function appointmentRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 5,
    agendaId: 1,
    status: "AGENDADO",
    slotStart: new Date(SLOT),
    slotDate: new Date("2026-11-03T00:00:00Z"),
    donorName: "Maria",
    donorEmail: "maria@example.com",
    anonymizedAt: null,
    agenda: { slug: "doacao-sangue", name: "Doação de sangue", timezone: "America/Sao_Paulo", instructions: null },
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  prismaMock = createPrismaMock();
  resetPublicRateLimits();
  ip = `10.1.0.${++ipSeq}`;
  process.env.CAPTACAO_PEPPER = PEPPER;
  process.env.CAPTACAO_PUBLIC_BASE_URL = "https://site.example/agendamento/{token}";
  process.env.TRUST_PROXY_HOPS = "1";
  setTransport({ send: vi.fn(async () => {}) });
  notifyEmailQueued.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow());
  prismaMock.captacaoQuestionario.findUnique.mockResolvedValue(questionarioRow());
  prismaMock.$queryRaw.mockResolvedValue([{ id: 1 }]);
  prismaMock.captacaoAgendamento.findMany.mockResolvedValue([]);
  prismaMock.captacaoAgendamento.create.mockImplementation(async ({ data }: any) => ({ id: 5, ...data }));
  prismaMock.captacaoEmailOutbox.create.mockImplementation(async ({ data }: any) => ({ id: 1, status: data.status }));
  prismaMock.captacaoEmailOutbox.count.mockResolvedValue(0);
  prismaMock.captacaoEmailOutbox.updateMany.mockResolvedValue({ count: 0 });
  prismaMock.captacaoResposta.deleteMany.mockResolvedValue({ count: 0 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete process.env.TRUST_PROXY_HOPS;
  delete process.env.CAPTACAO_PUBLIC_BASE_URL;
  delete process.env.CAPTACAO_MAX_PER_IP_DAY;
  delete process.env.CAPTACAO_EMAIL_MAX_PER_RECIPIENT_DAY;
  setTransport(undefined);
});

describe("global sem aviso de privacidade: nenhuma agenda é oferecida", () => {
  it("global vazio ou aviso em branco/curto: 404 na vitrine, na disponibilidade e no agendamento", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const texts of [null, { PRIVACY: "  ", HEALTH: HEALTH_CONSENT_TEXT }, { PRIVACY: "curto" }]) {
      setGlobalConsent(prismaMock, texts);
      expect((await request("GET", "/agendas/doacao-sangue")).status).toBe(404);
      expect((await request("GET", "/agendas/doacao-sangue/disponibilidade?from=2026-11-03&to=2026-11-03")).status).toBe(404);
      expect((await book()).status).toBe(404);
    }
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
  });

  it("global esvaziado entre a validação e o lock: 404 dentro da transação (nada gravado)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const versions = prismaMock.captacaoGlobalConsentVersion.findMany;
    versions.mockReset();
    // 1ª leitura (controller, fora da transação): completo; 2ª (sob o head travado): sem aviso
    versions.mockResolvedValueOnce(globalConsentRows()).mockResolvedValueOnce([]);
    expect((await book()).status).toBe(404);
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
  });
});

describe("prova de consentimento e nome do doador", () => {
  it("agendamento grava a versão global, a origem e o sha256 vindo da coluna notice_sha256 da versão", async () => {
    expect((await book()).status).toBe(201);
    const data = prismaMock.captacaoAgendamento.create.mock.calls[0][0].data;
    const privacy = prismaMock.globalConsent.rows.find((r: any) => r.kind === "PRIVACY");
    expect(data).toMatchObject({
      consentVersion: "G-1",
      consentSource: "GLOBAL",
      consentGlobalVersionId: privacy.id,
      consentNoticeSha256: privacy.noticeSha256,
      healthConsentSha256: sha256Hex(HEALTH_CONSENT_TEXT),
      guardianConsentSha256: null,
    });
    expect(data.consentNoticeSha256).toBe(noticeSha256(PRIVACY_NOTICE));
    // Ordem de lock: head (FOR SHARE) antes da agenda (FOR UPDATE)
    expect(prismaMock.lockLog).toEqual(["head:READ", "head:SHARE", "agenda:UPDATE"]);
  });

  it("o sha gravado é o da VERSÃO aceita (coluna), não um recálculo do texto: coluna é a prova", async () => {
    const rows = globalConsentRows();
    rows[0] = { ...rows[0], noticeSha256: "f".repeat(64) }; // sha "histórico" distinto do hash do texto corrente
    prismaMock.captacaoGlobalConsentVersion.findMany.mockResolvedValue(rows);
    expect((await book()).status).toBe(201);
    expect(prismaMock.captacaoAgendamento.create.mock.calls[0][0].data.consentNoticeSha256).toBe("f".repeat(64));
  });

  it("menor com autorização do responsável grava o sha do texto GLOBAL do responsável", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ minAge: 16, maxAge: 69 }));
    const res = await book(
      appointmentBody({ donor: { name: "Maria Silva", email: "maria@example.com", birthDate: "2009-06-01" }, guardianConsent: true }),
    );
    expect(res.status).toBe(201);
    expect(prismaMock.captacaoAgendamento.create.mock.calls[0][0].data).toMatchObject({
      guardianConsentSha256: sha256Hex(GUARDIAN_CONSENT_TEXT),
      healthConsentSha256: sha256Hex(HEALTH_CONSENT_TEXT),
    });
  });

  it("nome com URL/e-mail/dígitos => 400 em donor.name, nada gravado", async () => {
    for (const name of ["Pix em http://golpe.example", "maria@example.com", "Maria 2"]) {
      const res = await book(appointmentBody({ donor: { name, email: "maria@example.com" } }));
      expect(res.status, name).toBe(400);
      expect((await res.json()).fields["donor.name"]).toBeTruthy();
    }
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });
});

describe("teto persistente por ipHash por agenda/dia (CAPTACAO_MAX_PER_IP_DAY)", () => {
  const sameIp = () => hasher.ipHash(ip);
  const others = (n: number, ipHash: string | null) =>
    Array.from({ length: n }, (_, i) => ({ slotStart: new Date("2026-11-03T13:30:00Z"), status: "AGENDADO", personKey: `p${i}`, ipHash }));

  it("padrão 5: 5 ativos do mesmo ipHash no dia => 429 IP_DAILY_LIMIT; de outra rede não conta", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ slotCapacity: 50 }));
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue(others(5, sameIp()));
    const res = await book();
    expect(res.status).toBe(429);
    expect((await res.json()).code).toBe("IP_DAILY_LIMIT");
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
    // A contagem usa os agendamentos do dia lidos com a agenda travada (mesma transação)
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prismaMock.captacaoAgendamento.findMany.mock.calls[0][0].select).toMatchObject({ ipHash: true });

    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([...others(4, sameIp()), ...others(3, "outro")]);
    expect((await book()).status).toBe(201);
  });

  it("configurável; 0 desliga", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow({ slotCapacity: 50 }));
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue(others(1, sameIp()));
    process.env.CAPTACAO_MAX_PER_IP_DAY = "1";
    expect((await book()).status).toBe(429);
    process.env.CAPTACAO_MAX_PER_IP_DAY = "0";
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue(others(20, sameIp()));
    expect((await book()).status).toBe(201);
  });
});

describe("teto de e-mails por destinatário/dia (CAPTACAO_EMAIL_MAX_PER_RECIPIENT_DAY)", () => {
  it("no teto: 429 EMAIL_RECIPIENT_LIMIT antes de gravar (sem vaga presa) e sem disparo", async () => {
    prismaMock.captacaoEmailQuota.count.mockResolvedValue(5);
    const res = await book();
    expect(res.status).toBe(429);
    expect((await res.json()).code).toBe("EMAIL_RECIPIENT_LIMIT");
    // Conta pelo HMAC do e-mail canônico na tabela própria (não pelo outbox, que a anonimização limpa)
    expect(prismaMock.captacaoEmailQuota.count.mock.calls[0][0]).toEqual({
      where: { recipientHash: hasher.recipientHash("maria@example.com"), createdAt: { gte: new Date(NOW.getTime() - 24 * 60 * 60_000) } },
    });
    expect(prismaMock.captacaoAgendamento.create).not.toHaveBeenCalled();
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
    expect(prismaMock.captacaoEmailQuota.create).not.toHaveBeenCalled();
    expect(notifyEmailQueued).not.toHaveBeenCalled();
  });

  it("abaixo do teto envia normalmente e conta um uso (HMACs, sem e-mail em claro); 0 desliga a contagem", async () => {
    prismaMock.captacaoEmailQuota.count.mockResolvedValue(4);
    expect((await (await book()).json()).emailStatus).toBe("PENDING");
    expect(prismaMock.captacaoEmailQuota.create.mock.calls[0][0].data).toEqual({
      empresaOperadoraId: 1,
      recipientHash: hasher.recipientHash("maria@example.com"),
      ipHash: hasher.ipHash(ip),
      createdAt: NOW,
    });
    process.env.CAPTACAO_EMAIL_MAX_PER_RECIPIENT_DAY = "0";
    process.env.CAPTACAO_EMAIL_MAX_PER_IP_HOUR = "0";
    prismaMock.captacaoEmailQuota.count.mockClear();
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([]);
    resetPublicRateLimits();
    expect((await book(appointmentBody({ donor: { name: "Ana Souza", email: "ana@example.com" } }))).status).toBe(201);
    expect(prismaMock.captacaoEmailQuota.count).not.toHaveBeenCalled();
    delete process.env.CAPTACAO_EMAIL_MAX_PER_IP_HOUR;
  });
});

describe("cancelamento público: horário no UPDATE", () => {
  it("horário passou entre a leitura e o UPDATE: 409 NOT_CANCELLABLE, sem limpar nada", async () => {
    const token = generateToken();
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValueOnce(appointmentRow()).mockResolvedValueOnce(appointmentRow());
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValue({ count: 0 });
    const res = await request("POST", `/agendamentos/${token}/cancelar`, {});
    expect(res.status).toBe(409);
    expect(prismaMock.captacaoResposta.deleteMany).not.toHaveBeenCalled();
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
  });
});

describe("POST /agendamentos/:token/excluir (titular apaga os próprios dados)", () => {
  const token = generateToken();
  const auditRows = () => prismaMock.captacaoAuditLog.createMany.mock.calls.flatMap((c: any) => c[0].data);

  it("futuro AGENDADO: cancela SEM e-mail, anonimiza e audita SELF_ERASE, tudo numa transação", async () => {
    prismaMock.captacaoAgendamento.findUnique
      .mockResolvedValueOnce(appointmentRow()) // por token
      .mockResolvedValueOnce(appointmentRow({ status: "CANCELADO" })); // dentro do cancelamento
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.$queryRaw.mockResolvedValue([{ id: 5 }]);
    const res = await request("POST", `/agendamentos/${token}/excluir`, {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(prismaMock.captacaoAgendamento.findUnique.mock.calls[0][0].where).toEqual({ tokenHash: hashToken(token) });
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(prismaMock.captacaoAgendamento.updateMany.mock.calls[0][0].where).toEqual({ id: 5, status: "AGENDADO", slotStart: { gt: NOW } });
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
    expect(notifyEmailQueued).not.toHaveBeenCalled();
    // anonimização (UPDATE ... RETURNING) + respostas + outbox do agendamento
    const sql = prismaMock.$queryRaw.mock.calls.map((c: any) => c[0].join("?")).join("\n");
    expect(sql).toMatch(/"token_hash" = 'anon:' \|\| "id"/);
    expect(prismaMock.captacaoResposta.deleteMany).toHaveBeenCalledWith({ where: { agendamentoId: { in: [5] } } });
    expect(auditRows()).toEqual([{ empresaOperadoraId: 1, userId: null, action: "SELF_ERASE", agendaId: 1, agendamentoId: 5, at: NOW }]);
  });

  it("horário já passou ou presença registrada: só anonimiza (não cancela)", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValueOnce(appointmentRow({ status: "COMPARECEU", slotStart: new Date("2026-11-01T12:00:00Z") }));
    prismaMock.$queryRaw.mockResolvedValue([{ id: 5 }]);
    expect((await request("POST", `/agendamentos/${token}/excluir`, {})).status).toBe(200);
    expect(prismaMock.captacaoAgendamento.updateMany).not.toHaveBeenCalled();
    expect(auditRows()).toHaveLength(1);
  });

  it("idempotente no efeito: depois da exclusão o token não existe mais => 404 genérico; lixo => 404 sem consulta", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(appointmentRow({ anonymizedAt: NOW }));
    const again = await request("POST", `/agendamentos/${token}/excluir`, {});
    expect(again.status).toBe(404);
    expect(await again.json()).toEqual({ error: "Agendamento não encontrado", code: "NOT_FOUND" });
    expect(prismaMock.$transaction).not.toHaveBeenCalled();

    prismaMock.captacaoAgendamento.findUnique.mockClear();
    expect((await request("POST", "/agendamentos/abc/excluir", {})).status).toBe(404);
    expect(prismaMock.captacaoAgendamento.findUnique).not.toHaveBeenCalled();
  });

  it("compartilha o limitador das rotas de token (429 com Retry-After)", async () => {
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue(null);
    for (let i = 0; i < 30; i++) await request("POST", `/agendamentos/${token}/excluir`, {});
    const res = await request("POST", `/agendamentos/${token}/excluir`, {});
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBeTruthy();
  });
});
