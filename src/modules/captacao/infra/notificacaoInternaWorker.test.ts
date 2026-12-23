import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NOTIFICACAO_CONFIG_DEFAULTS, type NotificacaoConfig } from "../domain/notificacaoInterna.ts";
import type { MailMessage, MailTransport } from "../../../platform/mail/mailer.ts";

const outbox = vi.hoisted(() => ({
  claim: vi.fn(), countSentOrSendingSince: vi.fn(), failExhaustedStale: vi.fn(), markSent: vi.fn(), markRetry: vi.fn(), markFailed: vi.fn(), hasDue: vi.fn(),
}));
vi.mock("./CaptacaoNotificacaoInterna.ts", () => ({
  CaptacaoNotificacaoOutboxModel: outbox,
  CaptacaoNotificacaoConfigModel: { find: vi.fn() },
}));

const { processNotificacaoOutbox } = await import("./notificacaoInternaWorker.ts");
const { nextAttemptAfter } = await import("./emailWorker.ts");
const { setTransport } = await import("../../../platform/mail/mailer.ts");

// 12:00Z = 09:00 em Maceió (dentro da janela 08-20).
const NOW = new Date("2026-12-17T12:00:00Z");
const clock = () => NOW;
const cfg = (over: Partial<NotificacaoConfig> = {}): NotificacaoConfig => ({ ...NOTIFICACAO_CONFIG_DEFAULTS, enabled: true, updatedAt: null, ...over });
const row = (id: number, over: Record<string, unknown> = {}) => ({ id, toEmail: `u${id}@x.com`, subject: "s", textBody: "t", htmlBody: "<p>h</p>", attempts: 1, ...over });
const fakeTransport = (fail?: (m: MailMessage) => Error | null) => {
  const sent: MailMessage[] = [];
  const t: MailTransport = { send: vi.fn(async (m) => { const e = fail?.(m); if (e) throw e; sent.push(m); }) };
  return { t, sent };
};
/** claim devolve as linhas uma a uma e depois vazio. */
const queue = (rows: ReturnType<typeof row>[]) => {
  const q = [...rows];
  outbox.claim.mockImplementation(async () => (q.length ? [q.shift()] : []));
  outbox.hasDue.mockImplementation(async () => q.length > 0);
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  outbox.countSentOrSendingSince.mockResolvedValue(0);
  outbox.failExhaustedStale.mockResolvedValue(0);
  outbox.markSent.mockResolvedValue({ count: 1 });
  outbox.markRetry.mockResolvedValue({ count: 1 });
  outbox.markFailed.mockResolvedValue({ count: 1 });
});
afterEach(() => {
  setTransport(undefined);
  vi.restoreAllMocks();
});

describe("processNotificacaoOutbox", () => {
  it("envia o lote com espera aleatória ENTRE os envios (não antes do 1º nem depois do último)", async () => {
    queue([row(1), row(2), row(3)]);
    const { t, sent } = fakeTransport();
    const sleep = vi.fn(async () => {});
    const r = await processNotificacaoOutbox({ transport: t, config: cfg({ delayMinMs: 1000, delayMaxMs: 3000 }), clock, sleep, random: () => 0.5 });
    expect(r).toEqual({ sent: 3, retried: 0, failed: 0 });
    expect(sent.map((m) => m.to)).toEqual(["u1@x.com", "u2@x.com", "u3@x.com"]);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(2000, undefined);
    expect(outbox.markSent).toHaveBeenCalledTimes(3);
  });

  it("anexa as imagens que o HTML referencia por cid; aviso antigo (sem cid) segue sem anexo", async () => {
    queue([row(1, { htmlBody: '<img src="cid:astec@hemose">' }), row(2)]);
    const { t, sent } = fakeTransport();
    await processNotificacaoOutbox({ transport: t, config: cfg(), clock, sleep: async () => {} });
    expect(sent.map((m) => m.attachments?.map((a) => a.filename))).toEqual([["astec.png"], []]);
  });

  it("respeita o lote e o teto por hora", async () => {
    queue([row(1), row(2), row(3), row(4)]);
    const a = await processNotificacaoOutbox({ transport: fakeTransport().t, config: cfg({ batchSize: 2 }), clock, sleep: async () => {} });
    expect(a.sent).toBe(2);
    queue([row(5), row(6), row(7)]);
    outbox.countSentOrSendingSince.mockResolvedValue(99);
    const b = await processNotificacaoOutbox({ transport: fakeTransport().t, config: cfg({ maxPerHour: 100 }), clock, sleep: async () => {} });
    expect(b.sent).toBe(1);
    outbox.countSentOrSendingSince.mockResolvedValue(100);
    outbox.claim.mockClear();
    expect((await processNotificacaoOutbox({ transport: fakeTransport().t, config: cfg({ maxPerHour: 100 }), clock })).sent).toBe(0);
    expect(outbox.claim).not.toHaveBeenCalled();
  });

  it("fora da janela, desabilitado, sem config ou sem mailer: nada é reivindicado", async () => {
    const { t } = fakeTransport();
    await processNotificacaoOutbox({ transport: t, config: cfg({ windowStart: "13:00", windowEnd: "14:00" }), clock });
    await processNotificacaoOutbox({ transport: t, config: cfg({ enabled: false }), clock });
    await processNotificacaoOutbox({ transport: t, config: null, clock });
    await processNotificacaoOutbox({ transport: null, config: cfg(), clock });
    expect(outbox.claim).not.toHaveBeenCalled();
  });

  it("falha de envio: backoff de 1 min na 1ª tentativa, lastError só com código (sem e-mail)", async () => {
    queue([row(1, { attempts: 1 })]);
    const { t } = fakeTransport(() => Object.assign(new Error("550 rejeitou u1@x.com"), { code: "EENVELOPE", responseCode: 550 }));
    const r = await processNotificacaoOutbox({ transport: t, config: cfg(), clock, sleep: async () => {} });
    expect(r).toEqual({ sent: 0, retried: 1, failed: 0 });
    const [id, next, code] = outbox.markRetry.mock.calls[0];
    expect(id).toBe(1);
    expect(next).toEqual(nextAttemptAfter(1, NOW));
    expect(code).toBe("EENVELOPE 550");
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("u1@x.com");
  });

  it("5ª falha => FAILED", async () => {
    queue([row(1, { attempts: 5 })]);
    const { t } = fakeTransport(() => new Error("x"));
    const r = await processNotificacaoOutbox({ transport: t, config: cfg(), clock, sleep: async () => {} });
    expect(r).toEqual({ sent: 0, retried: 0, failed: 1 });
    expect(outbox.markFailed).toHaveBeenCalledWith(1, "SEND_ERROR", NOW);
  });

  it("linha sem conteúdo (apagado) => FAILED MISSING_CONTENT sem enviar", async () => {
    queue([row(1, { htmlBody: null })]);
    const { t, sent } = fakeTransport();
    await processNotificacaoOutbox({ transport: t, config: cfg(), clock });
    expect(sent).toHaveLength(0);
    expect(outbox.markFailed).toHaveBeenCalledWith(1, "MISSING_CONTENT", NOW);
  });

  it("claim: uma linha por vez, SENDING preso reivindicado depois de 5 min", async () => {
    queue([row(1), row(2)]);
    await processNotificacaoOutbox({ transport: fakeTransport().t, config: cfg(), clock, sleep: async () => {} });
    expect(outbox.claim).toHaveBeenCalledWith(expect.objectContaining({ limit: 1, maxAttempts: 5, staleBefore: new Date(NOW.getTime() - 5 * 60_000) }));
  });

  it("aborto (shutdown) interrompe o lote", async () => {
    queue([row(1), row(2), row(3)]);
    const ctl = new AbortController();
    const { t, sent } = fakeTransport();
    await processNotificacaoOutbox({ transport: t, config: cfg(), clock, signal: ctl.signal, sleep: async () => ctl.abort() });
    expect(sent).toHaveLength(1);
    expect(outbox.claim).toHaveBeenCalledTimes(1);
  });
});
