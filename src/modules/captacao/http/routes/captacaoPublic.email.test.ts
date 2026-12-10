import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { createPrismaMock } from "../../../../test/prismaMock.ts";
import { NOW, PEPPER, agendaRow, appointmentBody, questionarioRow } from "../../../../test/captacaoFixtures.ts";

// Fluxo real rota -> booking -> outbox -> worker (tentativa imediata), com SMTP falhando.
// Regra: falha de e-mail NUNCA altera o agendamento; o 201 sai antes e o outbox fica PENDING/FAILED.
let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", async () => ({
  db: () => prismaMock,
  dbUnscoped: (await import("../../../../test/publicTenantFake.ts")).dbUnscopedFake,
}));

const captacaoPublic = (await import("./captacaoPublic.ts")).default;
const { resetPublicRateLimits } = await import("./captacaoPublic.ts");
const { errorHandler } = await import("../../../../platform/http/errorHandler.ts");
const { setTransport } = await import("../../../../platform/mail/mailer.ts");
const { idleEmailWorker, MAX_ATTEMPTS } = await import("../../infra/emailWorker.ts");

const MOUNT = "/api/public/captacao";
/** Rotas por empresa: slug da empresa no caminho (a empresa Padrão, id 1, no resolver de teste). */
const BASE = `${MOUNT}/e/padrao`;
let ipSeq = 0;

function book() {
  const a = new Hono();
  a.route(MOUNT, captacaoPublic);
  a.onError(errorHandler);
  return a.request(`${BASE}/agendas/doacao-sangue/agendamentos`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": `10.9.0.${++ipSeq}` },
    body: JSON.stringify(appointmentBody()),
  });
}

const smtpDown = () => ({
  send: vi.fn(async () => {
    throw Object.assign(new Error("connect ECONNREFUSED para maria@example.com"), { code: "ECONNECTION" });
  }),
});

/** Outbox como o banco devolveria no claim: o que o booking acabou de gravar. */
function claimedFromCreate(attempts: number) {
  const data = prismaMock.captacaoEmailOutbox.create.mock.calls[0][0].data;
  return [{ id: 1, toEmail: data.toEmail, subject: data.subject, textBody: data.textBody, htmlBody: data.htmlBody, attempts }];
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  prismaMock = createPrismaMock();
  resetPublicRateLimits();
  process.env.CAPTACAO_PEPPER = PEPPER;
  process.env.CAPTACAO_PUBLIC_BASE_URL = "https://site.example/agendamento/{token}";
  process.env.TRUST_PROXY = "true";
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  prismaMock.captacaoAgenda.findUnique.mockResolvedValue(agendaRow());
  prismaMock.captacaoQuestionario.findUnique.mockResolvedValue(questionarioRow());
  prismaMock.captacaoAgendamento.findMany.mockResolvedValue([]);
  prismaMock.captacaoAgendamento.create.mockImplementation(async ({ data }: any) => ({ id: 5, ...data }));
  prismaMock.captacaoEmailOutbox.create.mockResolvedValue({ id: 1, status: "PENDING" });
  prismaMock.captacaoEmailOutbox.updateMany.mockResolvedValue({ count: 1 });
});

afterEach(async () => {
  await idleEmailWorker();
  setTransport(undefined);
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete process.env.TRUST_PROXY;
  delete process.env.CAPTACAO_PUBLIC_BASE_URL;
});

/** updateMany de agendamento além da expiração de pendentes vencidos (feita sob o lock na criação). */
const agendamentoWrites = () =>
  prismaMock.captacaoAgendamento.updateMany.mock.calls.filter((c: any) => c[0].data.status !== "EXPIRADO");

describe("SMTP fora do ar na criação do agendamento", () => {
  it("201 com emailStatus PENDING; o e-mail volta a PENDING com backoff e o agendamento fica intacto", async () => {
    const transport = smtpDown();
    setTransport(transport);
    // 1ª $queryRaw = lock da agenda; 2ª = claim do worker
    prismaMock.$queryRaw.mockResolvedValueOnce([{ id: 1 }]).mockImplementationOnce(async () => claimedFromCreate(1));

    const res = await book();
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.emailStatus).toBe("PENDING");
    expect(body).not.toHaveProperty("token");

    await idleEmailWorker();
    expect(transport.send).toHaveBeenCalledTimes(1);
    const retry = prismaMock.captacaoEmailOutbox.updateMany.mock.calls.at(-1)[0];
    expect(retry.where).toEqual({ id: 1, status: "SENDING" });
    expect(retry.data).toMatchObject({ status: "PENDING", lastError: "ECONNECTION", nextAttemptAt: new Date(NOW.getTime() + 60_000) });

    expect(prismaMock.captacaoAgendamento.create).toHaveBeenCalledTimes(1);
    expect(prismaMock.captacaoAgendamento.update).not.toHaveBeenCalled();
    expect(agendamentoWrites()).toEqual([]);
    expect(prismaMock.captacaoAgendamento.delete).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgendamento.deleteMany).not.toHaveBeenCalled();
  });

  it("última tentativa falhou => FAILED, agendamento intacto", async () => {
    setTransport(smtpDown());
    prismaMock.$queryRaw.mockResolvedValueOnce([{ id: 1 }]).mockImplementationOnce(async () => claimedFromCreate(MAX_ATTEMPTS));
    expect((await book()).status).toBe(201);
    await idleEmailWorker();
    expect(prismaMock.captacaoEmailOutbox.updateMany.mock.calls.at(-1)[0].data).toMatchObject({ status: "FAILED", lastError: "ECONNECTION" });
    expect(agendamentoWrites()).toEqual([]);
  });

  it("até o claim falhando (banco do outbox indisponível) o 201 já saiu e nada é desfeito", async () => {
    setTransport(smtpDown());
    prismaMock.$queryRaw.mockResolvedValueOnce([{ id: 1 }]).mockRejectedValueOnce(Object.assign(new Error("x"), { code: "P1001" }));
    expect((await book()).status).toBe(201);
    await idleEmailWorker();
    expect(prismaMock.captacaoAgendamento.deleteMany).not.toHaveBeenCalled();
    expect((console.error as any).mock.calls.flat().join(" ")).toContain("P1001");
  });
});
