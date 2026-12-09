import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPrismaMock } from "../../../test/prismaMock.ts";
import { NOW, PEPPER } from "../../../test/captacaoFixtures.ts";

let prismaMock: any = createPrismaMock();
vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));

const { IP_CAP, RECIPIENT_CAP, checkEmailBudget, enqueueCaptacaoEmail, reserveEmailBudget } = await import("./captacaoEmailQueue.ts");
const { createCaptacaoHasher } = await import("../infra/captacaoToken.ts");
const { setTransport } = await import("../../../platform/mail/mailer.ts");

const hasher = createCaptacaoHasher(PEPPER);
const IP = hasher.ipHash("203.0.113.7");
const appt = { id: 5, donorEmail: "Maria.Silva+x@gmail.com" };
const render = vi.fn(() => ({ subject: "s", text: "t", html: "h" }));

beforeEach(() => {
  prismaMock = createPrismaMock();
  process.env.CAPTACAO_PEPPER = PEPPER;
  setTransport({ send: vi.fn(async () => {}) });
  render.mockClear();
  prismaMock.captacaoEmailQuota.count.mockResolvedValue(0);
  prismaMock.captacaoEmailQuota.create.mockResolvedValue({ id: 1 });
  prismaMock.captacaoEmailOutbox.create.mockImplementation(async ({ data }: any) => ({ id: 9, status: data.status, lastError: data.lastError ?? null }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  setTransport(undefined);
  delete process.env.CAPTACAO_EMAIL_MAX_PER_IP_HOUR;
  delete process.env.CAPTACAO_EMAIL_MAX_PER_RECIPIENT_DAY;
});

describe("orçamento de e-mail (captacao_email_quota)", () => {
  it("teto por destinatário pelo e-mail canônico; por rede só quando pedido (enforceIpBudget)", async () => {
    prismaMock.captacaoEmailQuota.count.mockImplementation(async ({ where }: any) => (where.ipHash ? 20 : 4));
    expect(await checkEmailBudget(prismaMock, appt.donorEmail, { ipHash: IP }, NOW)).toBeNull();
    expect(await checkEmailBudget(prismaMock, appt.donorEmail, { ipHash: IP, enforceIpBudget: true }, NOW)).toBe(IP_CAP);
    expect(prismaMock.captacaoEmailQuota.count.mock.calls[0][0].where.recipientHash).toBe(hasher.recipientHash("mariasilva@gmail.com"));

    prismaMock.captacaoEmailQuota.count.mockResolvedValue(5);
    expect(await checkEmailBudget(prismaMock, appt.donorEmail, {}, NOW)).toBe(RECIPIENT_CAP);
  });

  it("reserve: estourou => nada gravado; coube => conta um uso com a rede", async () => {
    prismaMock.captacaoEmailQuota.count.mockResolvedValue(5);
    expect(await reserveEmailBudget(prismaMock, appt.donorEmail, { ipHash: IP }, NOW)).toBe(RECIPIENT_CAP);
    expect(prismaMock.captacaoEmailQuota.create).not.toHaveBeenCalled();

    prismaMock.captacaoEmailQuota.count.mockResolvedValue(0);
    expect(await reserveEmailBudget(prismaMock, appt.donorEmail, { ipHash: IP }, NOW)).toBeNull();
    expect(prismaMock.captacaoEmailQuota.create.mock.calls[0][0]).toEqual({
      data: { empresaOperadoraId: 1, recipientHash: hasher.recipientHash("mariasilva@gmail.com"), ipHash: IP, createdAt: NOW },
      select: { id: true },
    });
  });

  it("enqueue: teto estourado => SKIPPED com o motivo, sem renderizar o corpo", async () => {
    prismaMock.captacaoEmailQuota.count.mockResolvedValue(5);
    const row = await enqueueCaptacaoEmail(prismaMock, appt, "CANCELLATION", render, NOW);
    expect(row).toMatchObject({ status: "SKIPPED", lastError: RECIPIENT_CAP });
    expect(render).not.toHaveBeenCalled();
  });

  it("enqueue com orçamento já reservado não confere nem conta de novo", async () => {
    const row = await enqueueCaptacaoEmail(prismaMock, appt, "CONFIRMATION_REQUEST", render, NOW, { reserved: true });
    expect(row).toMatchObject({ status: "PENDING" });
    expect(prismaMock.captacaoEmailQuota.count).not.toHaveBeenCalled();
    expect(prismaMock.captacaoEmailQuota.create).not.toHaveBeenCalled();
    // O endereço de envio é o real (não o canônico)
    expect(prismaMock.captacaoEmailOutbox.create.mock.calls[0][0].data.toEmail).toBe(appt.donorEmail);
  });

  it("sem pepper não há HMAC: orçamento não é contado, o e-mail segue (o POST público já exige o pepper)", async () => {
    delete process.env.CAPTACAO_PEPPER;
    const row = await enqueueCaptacaoEmail(prismaMock, appt, "CANCELLATION", render, NOW, { ipHash: IP, enforceIpBudget: true });
    expect(row).toMatchObject({ status: "PENDING" });
    expect(prismaMock.captacaoEmailQuota.count).not.toHaveBeenCalled();
    expect(prismaMock.captacaoEmailQuota.create).not.toHaveBeenCalled();
  });

  it("sem e-mail => nada; mailer desligado => SKIPPED sem consultar o orçamento", async () => {
    expect(await enqueueCaptacaoEmail(prismaMock, { id: 1, donorEmail: null }, "CANCELLATION", render, NOW)).toBeNull();
    setTransport(null);
    expect(await enqueueCaptacaoEmail(prismaMock, appt, "CANCELLATION", render, NOW)).toMatchObject({ status: "SKIPPED" });
    expect(prismaMock.captacaoEmailQuota.count).not.toHaveBeenCalled();
  });
});
