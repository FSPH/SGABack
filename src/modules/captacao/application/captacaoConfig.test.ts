import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  CAPTACAO_ENV,
  CAPTCHA_DISABLED_IGNORED,
  captchaBypassAllowed,
  captacaoSetting,
  intFromEnv,
  publicLinksProblem,
  publicOrigin,
  resetCaptacaoConfigWarnings,
  captchaProblem,
  warnCaptacaoBootConfig,
} from "./captacaoConfig.ts";

beforeEach(() => {
  resetCaptacaoConfigWarnings();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

describe("captacaoConfig", () => {
  it("padrões documentados no .env.example", () => {
    expect(captacaoSetting("retentionDays", {})).toBe(90);
    expect(captacaoSetting("answersRetentionDays", {})).toBe(7);
    expect(captacaoSetting("auditRetentionDays", {})).toBe(365);
    expect(captacaoSetting("maxPerIpDay", {})).toBe(5);
    expect(captacaoSetting("emailMaxPerRecipientDay", {})).toBe(5);
    expect(captacaoSetting("emailMaxPerHour", {})).toBe(300);
    expect(captacaoSetting("confirmTtlMinutes", {})).toBe(30);
    expect(captacaoSetting("emailMaxPerIpHour", {})).toBe(20);
  });

  it("CAPTACAO_CONFIRM_TTL_MINUTES: 5..1440; fora da faixa => 30", () => {
    expect(captacaoSetting("confirmTtlMinutes", { CAPTACAO_CONFIRM_TTL_MINUTES: "15" })).toBe(15);
    expect(captacaoSetting("confirmTtlMinutes", { CAPTACAO_CONFIRM_TTL_MINUTES: "1" })).toBe(30);
    expect(captacaoSetting("confirmTtlMinutes", { CAPTACAO_CONFIRM_TTL_MINUTES: "5000" })).toBe(30);
  });

  it("valor válido é usado (inclusive 0 onde 0 desliga o teto)", () => {
    expect(captacaoSetting("maxPerIpDay", { CAPTACAO_MAX_PER_IP_DAY: "0" })).toBe(0);
    expect(captacaoSetting("answersRetentionDays", { CAPTACAO_ANSWERS_RETENTION_DAYS: " 3 " })).toBe(3);
  });

  it("inválido/fora da faixa => padrão, com UM aviso por variável (sem o valor)", () => {
    const spec = CAPTACAO_ENV.retentionDays;
    for (const bad of ["0", "-1", "1.5", "abc", "99999"]) expect(intFromEnv(spec, { [spec.name]: bad })).toBe(90);
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect((console.warn as any).mock.calls[0][0]).toContain("CAPTACAO_RETENTION_DAYS inválido");
    expect((console.warn as any).mock.calls[0][0]).not.toContain("abc");
  });
});

describe("links públicos dos e-mails (CAPTACAO_PUBLIC_BASE_URL / CONFIRM_URL)", () => {
  const BASE = "https://site.example/agendamento/{token}";

  it("base obrigatória e http(s); confirmação opcional, mas válida se presente", () => {
    expect(publicLinksProblem({ CAPTACAO_PUBLIC_BASE_URL: BASE })).toBeNull();
    expect(publicLinksProblem({ CAPTACAO_PUBLIC_BASE_URL: "https://site.example/a", CAPTACAO_PUBLIC_CONFIRM_URL: "https://site.example/c?x={token}" })).toBeNull();
    expect(publicLinksProblem({})).toMatch(/BASE_URL não definida/);
    expect(publicLinksProblem({ CAPTACAO_PUBLIC_BASE_URL: "  " })).toMatch(/BASE_URL não definida/);
    // Só a de confirmação não basta: o e-mail de confirmação leva o link de consulta/cancelamento
    expect(publicLinksProblem({ CAPTACAO_PUBLIC_CONFIRM_URL: BASE })).toMatch(/BASE_URL não definida/);
    expect(publicLinksProblem({ CAPTACAO_PUBLIC_BASE_URL: "javascript:alert(1)" })).toMatch(/BASE_URL não é uma URL/);
    expect(publicLinksProblem({ CAPTACAO_PUBLIC_BASE_URL: BASE, CAPTACAO_PUBLIC_CONFIRM_URL: "nao-e-url" })).toMatch(/CONFIRM_URL não é uma URL/);
  });

  it("boot: em produção avisa (console.error, sem o valor); fora de produção fica em silêncio", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const secret = { CAPTACAO_CAPTCHA_SECRET: "s3cret" };
    expect(warnCaptacaoBootConfig({ NODE_ENV: "production", ...secret })).toEqual(["CAPTACAO_PUBLIC_BASE_URL não definida"]);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("503"));
    expect(warnCaptacaoBootConfig({ NODE_ENV: "production", CAPTACAO_PUBLIC_BASE_URL: BASE, ...secret })).toEqual([]);
    expect(warnCaptacaoBootConfig({ NODE_ENV: "production", CAPTACAO_PUBLIC_BASE_URL: BASE })).toEqual(["CAPTACAO_CAPTCHA_SECRET não definida"]);
    expect(captchaProblem({ CAPTACAO_CAPTCHA_SECRET: "  " })).toBe("CAPTACAO_CAPTCHA_SECRET não definida");
    expect(warnCaptacaoBootConfig({ NODE_ENV: "development" })).toEqual([]);
    expect(console.error).toHaveBeenCalledTimes(2);
  });

  it("boot: CAPTACAO_CAPTCHA_DISABLED=true em produção é ignorado, com aviso", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const env = { NODE_ENV: "production", CAPTACAO_PUBLIC_BASE_URL: BASE, CAPTACAO_CAPTCHA_SECRET: "s", CAPTACAO_CAPTCHA_DISABLED: "true" };
    expect(warnCaptacaoBootConfig(env)).toEqual([CAPTCHA_DISABLED_IGNORED]);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("ignorado"));
  });

  it("captchaBypassAllowed: só com opt-in true E NODE_ENV development/test", () => {
    const on = { CAPTACAO_CAPTCHA_DISABLED: "true" };
    expect(captchaBypassAllowed({ ...on, NODE_ENV: "development" })).toBe(true);
    expect(captchaBypassAllowed({ ...on, NODE_ENV: "test" })).toBe(true);
    expect(captchaBypassAllowed({ ...on, NODE_ENV: "production" })).toBe(false);
    expect(captchaBypassAllowed(on)).toBe(false);
    expect(captchaBypassAllowed({ NODE_ENV: "development" })).toBe(false);
  });
});

describe("publicOrigin (origem dos links de convite)", () => {
  const env = (v?: string) => ({ CAPTACAO_PUBLIC_BASE_URL: v }) as NodeJS.ProcessEnv;
  it("deriva só esquema+host+porta da mesma variável dos e-mails (caminho, fragmento e {token} descartados)", () => {
    expect(publicOrigin(env("https://site.example/unidades/x/agendamento/confirmar#{token}"))).toBe("https://site.example");
    expect(publicOrigin(env("http://172.23.84.202:3000/agendamento/{token}"))).toBe("http://172.23.84.202:3000");
    expect(publicOrigin(env("https://site.example/agendamento"))).toBe("https://site.example");
  });
  it("ausente, vazia ou não-http(s) => null", () => {
    expect(publicOrigin(env())).toBeNull();
    expect(publicOrigin(env("  "))).toBeNull();
    expect(publicOrigin(env("javascript:alert(1)"))).toBeNull();
    expect(publicOrigin(env("não é url"))).toBeNull();
  });
});
