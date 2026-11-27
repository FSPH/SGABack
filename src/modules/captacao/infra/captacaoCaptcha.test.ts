import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { CAPTCHA_TIMEOUT_MS, TURNSTILE_VERIFY_URL, resetCaptchaWarning, verifyCaptcha, type CaptchaFetch } from "./captacaoCaptcha.ts";
import { CaptacaoError } from "../application/captacaoErrors.ts";

const env = (extra: Record<string, string> = {}) => ({ CAPTACAO_CAPTCHA_SECRET: "sec", ...extra }) as NodeJS.ProcessEnv;
const reply = (json: unknown, ok = true) => vi.fn<CaptchaFetch>(async () => ({ ok, json: async () => json }));
const fail = async (p: Promise<unknown>) => (await p.then(() => null, (e) => e)) as CaptacaoError;

beforeEach(() => {
  resetCaptchaWarning();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("verifyCaptcha (Turnstile)", () => {
  it("sucesso: POST form no siteverify com secret, response e remoteip, com timeout curto", async () => {
    const fetchImpl = reply({ success: true });
    await verifyCaptcha("tok", "203.0.113.9", { env: env(), fetchImpl });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(TURNSTILE_VERIFY_URL);
    expect(init.method).toBe("POST");
    expect(Object.fromEntries(init.body)).toEqual({ secret: "sec", response: "tok", remoteip: "203.0.113.9" });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(CAPTCHA_TIMEOUT_MS).toBeLessThanOrEqual(5000);
  });

  it("sem IP resolvido não envia remoteip", async () => {
    const fetchImpl = reply({ success: true });
    await verifyCaptcha("tok", null, { env: env(), fetchImpl });
    expect(Object.fromEntries(fetchImpl.mock.calls[0][1].body)).toEqual({ secret: "sec", response: "tok" });
  });

  it("token ausente, vazio, não-string ou gigante => 400 CAPTCHA_FAILED sem chamar o provedor", async () => {
    for (const token of [undefined, "", 42, null, "x".repeat(2049)]) {
      const fetchImpl = reply({ success: true });
      const err = await fail(verifyCaptcha(token, "1.1.1.1", { env: env(), fetchImpl }));
      expect(err).toMatchObject({ status: 400, code: "CAPTCHA_FAILED" });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("success=false => 403 CAPTCHA_FAILED", async () => {
    expect(await fail(verifyCaptcha("tok", null, { env: env(), fetchImpl: reply({ success: false }) }))).toMatchObject({ status: 403, code: "CAPTCHA_FAILED" });
  });

  it("falha de rede, HTTP não-2xx, JSON malformado ou formato inesperado => 503 CAPTCHA_UNAVAILABLE e log sem token", async () => {
    const cases: CaptchaFetch[] = [
      async () => {
        throw new Error("boom tok-secreto");
      },
      async () => ({ ok: false, json: async () => ({ success: true }) }),
      async () => ({
        ok: true,
        json: async () => {
          throw new SyntaxError("x");
        },
      }),
      async () => ({ ok: true, json: async () => ({ success: "true" }) }),
      async () => ({ ok: true, json: async () => null }),
    ];
    for (const fetchImpl of cases) {
      expect(await fail(verifyCaptcha("tok-secreto", null, { env: env(), fetchImpl }))).toMatchObject({ status: 503, code: "CAPTCHA_UNAVAILABLE" });
    }
    expect(JSON.stringify((console.error as any).mock.calls)).not.toMatch(/tok-secreto|sec/);
  });

  it("timeout: o AbortSignal aborta o fetch => 503 CAPTCHA_UNAVAILABLE", async () => {
    const fetchImpl: CaptchaFetch = (_url, init) =>
      new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    expect(await fail(verifyCaptcha("tok", null, { env: env(), fetchImpl, timeoutMs: 10 }))).toMatchObject({ status: 503, code: "CAPTCHA_UNAVAILABLE" });
  });

  it("segredo ausente (ou em branco), sem opt-in, em qualquer NODE_ENV (inclusive indefinido) => 503 fail-closed", async () => {
    for (const nodeEnv of ["production", "development", "test", "staging", undefined]) {
      for (const secret of [undefined, "  "]) {
        const fetchImpl = reply({ success: true });
        const e = { ...(nodeEnv ? { NODE_ENV: nodeEnv } : {}), ...(secret === undefined ? {} : { CAPTACAO_CAPTCHA_SECRET: secret }) } as NodeJS.ProcessEnv;
        expect(await fail(verifyCaptcha("tok", null, { env: e, fetchImpl }))).toMatchObject({ status: 503, code: "CAPTCHA_UNAVAILABLE" });
        expect(fetchImpl).not.toHaveBeenCalled();
      }
    }
  });

  it("opt-in CAPTACAO_CAPTCHA_DISABLED=true em development/test: pula a verificação e avisa uma única vez", async () => {
    for (const nodeEnv of ["development", "test"]) {
      resetCaptchaWarning();
      vi.mocked(console.warn).mockClear();
      const fetchImpl = reply({ success: true });
      const e = { NODE_ENV: nodeEnv, CAPTACAO_CAPTCHA_DISABLED: "true" } as NodeJS.ProcessEnv;
      await verifyCaptcha(undefined, null, { env: e, fetchImpl });
      await verifyCaptcha("tok", null, { env: e, fetchImpl });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalledTimes(1);
      expect((console.warn as any).mock.calls[0][0]).toContain("CAPTACAO_CAPTCHA_DISABLED");
    }
  });

  it("opt-in é ignorado em production, NODE_ENV indefinido/desconhecido ou valor diferente de true", async () => {
    const cases = [
      { NODE_ENV: "production", CAPTACAO_CAPTCHA_DISABLED: "true" },
      { CAPTACAO_CAPTCHA_DISABLED: "true" },
      { NODE_ENV: "staging", CAPTACAO_CAPTCHA_DISABLED: "true" },
      { NODE_ENV: "development", CAPTACAO_CAPTCHA_DISABLED: "1" },
      { NODE_ENV: "development", CAPTACAO_CAPTCHA_DISABLED: "false" },
    ];
    for (const e of cases) {
      expect(await fail(verifyCaptcha("tok", null, { env: e as NodeJS.ProcessEnv, fetchImpl: reply({ success: true }) }))).toMatchObject({ status: 503, code: "CAPTCHA_UNAVAILABLE" });
    }
  });

  it("com segredo, o opt-in não desliga a verificação", async () => {
    const fetchImpl = reply({ success: false });
    const e = env({ NODE_ENV: "development", CAPTACAO_CAPTCHA_DISABLED: "true" });
    expect(await fail(verifyCaptcha("tok", null, { env: e, fetchImpl }))).toMatchObject({ status: 403 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
