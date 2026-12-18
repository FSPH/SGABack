import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { WHATSAPP_CONFIG_DEFAULTS, type WhatsappConfig } from "../domain/notificacaoWhatsapp.ts";
import type { WhatsAppMessage, WhatsAppTransport } from "../../../platform/whatsapp/whatsapp.ts";

const outbox = vi.hoisted(() => ({
  claim: vi.fn(), countSentOrSendingSince: vi.fn(), failExhaustedStale: vi.fn(), markSent: vi.fn(), markRetry: vi.fn(), markFailed: vi.fn(), hasDue: vi.fn(),
}));
vi.mock("./CaptacaoNotificacaoWhatsappOutbox.ts", () => ({ CaptacaoNotificacaoWhatsappOutboxModel: outbox }));
vi.mock("./CaptacaoNotificacaoWhatsapp.ts", () => ({ CaptacaoNotificacaoWhatsappConfigModel: { find: vi.fn() } }));

const { processWhatsappOutbox, startNotificacaoWhatsappWorker } = await import("./notificacaoWhatsappWorker.ts");
const { nextAttemptAfter } = await import("./emailWorker.ts");
const { setWhatsAppTransport } = await import("../../../platform/whatsapp/whatsapp.ts");

// 12:00Z = 09:00 em Maceió (dentro da janela 08-20).
const NOW = new Date("2026-12-17T12:00:00Z");
const clock = () => NOW;
const cfg = (over: Partial<WhatsappConfig> = {}): WhatsappConfig => ({ ...WHATSAPP_CONFIG_DEFAULTS, enabled: true, updatedAt: null, ...over });
const row = (id: number, over: Record<string, unknown> = {}) => ({ id, toPhone: `55829999988${id}0`.slice(0, 13), textBody: `texto ${id}`, attempts: 1, ...over });
const fakeTransport = (fail?: (m: WhatsAppMessage) => Error | null) => {
  const sent: WhatsAppMessage[] = [];
  const t: WhatsAppTransport = { send: vi.fn(async (m) => { const e = fail?.(m); if (e) throw e; sent.push(m); }) };
  return { t, sent };
};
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
  setWhatsAppTransport(undefined);
  vi.restoreAllMocks();
});

describe("processWhatsappOutbox", () => {
  it("envia o lote com espera aleatória ENTRE os envios (não antes do 1º nem depois do último)", async () => {
    queue([row(1), row(2), row(3)]);
    const { t, sent } = fakeTransport();
    const sleep = vi.fn(async () => {});
    const r = await processWhatsappOutbox({ transport: t, config: cfg({ delayMinMs: 1000, delayMaxMs: 3000 }), clock, sleep, random: () => 0.5 });
    expect(r).toEqual({ sent: 3, retried: 0, failed: 0 });
    expect(sent.map((m) => m.text)).toEqual(["texto 1", "texto 2", "texto 3"]);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(2000, undefined);
    expect(outbox.markSent).toHaveBeenCalledTimes(3);
  });

  it("respeita o lote e o teto por hora", async () => {
    queue([row(1), row(2), row(3), row(4)]);
    expect((await processWhatsappOutbox({ transport: fakeTransport().t, config: cfg({ batchSize: 2 }), clock, sleep: async () => {} })).sent).toBe(2);
    queue([row(5), row(6), row(7)]);
    outbox.countSentOrSendingSince.mockResolvedValue(29);
    expect((await processWhatsappOutbox({ transport: fakeTransport().t, config: cfg({ maxPerHour: 30 }), clock, sleep: async () => {} })).sent).toBe(1);
    outbox.countSentOrSendingSince.mockResolvedValue(30);
    outbox.claim.mockClear();
    expect((await processWhatsappOutbox({ transport: fakeTransport().t, config: cfg({ maxPerHour: 30 }), clock })).sent).toBe(0);
    expect(outbox.claim).not.toHaveBeenCalled();
  });

  it("fora da janela, desabilitado, sem config ou sem transporte: nada é reivindicado", async () => {
    const { t } = fakeTransport();
    await processWhatsappOutbox({ transport: t, config: cfg({ windowStart: "13:00", windowEnd: "14:00" }), clock });
    await processWhatsappOutbox({ transport: t, config: cfg({ enabled: false }), clock });
    await processWhatsappOutbox({ transport: t, config: null, clock });
    await processWhatsappOutbox({ transport: null, config: cfg(), clock });
    expect(outbox.claim).not.toHaveBeenCalled();
  });

  it("falha de envio: backoff de 1 min na 1ª tentativa; lastError e log só com código (sem telefone)", async () => {
    queue([row(1, { attempts: 1, toPhone: "5582999998888" })]);
    const { t } = fakeTransport(() => new Error("Evolution API erro 400: número 5582999998888 inválido"));
    const r = await processWhatsappOutbox({ transport: t, config: cfg(), clock, sleep: async () => {} });
    expect(r).toEqual({ sent: 0, retried: 1, failed: 0 });
    const [id, next, code] = outbox.markRetry.mock.calls[0];
    expect(id).toBe(1);
    expect(next).toEqual(nextAttemptAfter(1, NOW));
    expect(code).toBe("SEND_ERROR");
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("5582999998888");
  });

  it("5ª falha => FAILED", async () => {
    queue([row(1, { attempts: 5 })]);
    const r = await processWhatsappOutbox({ transport: fakeTransport(() => new Error("x")).t, config: cfg(), clock, sleep: async () => {} });
    expect(r).toEqual({ sent: 0, retried: 0, failed: 1 });
    expect(outbox.markFailed).toHaveBeenCalledWith(1, "SEND_ERROR", NOW);
  });

  it("linha sem conteúdo => FAILED MISSING_CONTENT sem enviar", async () => {
    queue([row(1, { textBody: null })]);
    const { t, sent } = fakeTransport();
    await processWhatsappOutbox({ transport: t, config: cfg(), clock });
    expect(sent).toHaveLength(0);
    expect(outbox.markFailed).toHaveBeenCalledWith(1, "MISSING_CONTENT", NOW);
  });

  it("claim: uma linha por vez, SENDING preso reivindicado depois de 5 min", async () => {
    queue([row(1), row(2)]);
    await processWhatsappOutbox({ transport: fakeTransport().t, config: cfg(), clock, sleep: async () => {} });
    expect(outbox.claim).toHaveBeenCalledWith(expect.objectContaining({ limit: 1, maxAttempts: 5, staleBefore: new Date(NOW.getTime() - 5 * 60_000) }));
  });

  it("aborto (shutdown) interrompe o lote", async () => {
    queue([row(1), row(2), row(3)]);
    const ctl = new AbortController();
    const { t, sent } = fakeTransport();
    await processWhatsappOutbox({ transport: t, config: cfg(), clock, signal: ctl.signal, sleep: async () => ctl.abort() });
    expect(sent).toHaveLength(1);
  });
});

describe("startNotificacaoWhatsappWorker", () => {
  it("sem Evolution configurada não agenda nada", async () => {
    setWhatsAppTransport(null);
    const spy = vi.spyOn(globalThis, "setInterval");
    const h = startNotificacaoWhatsappWorker(10);
    expect(spy).not.toHaveBeenCalled();
    await h.stop();
  });
});
