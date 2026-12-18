import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  CAPTACAO_ENV,
  CAPTCHA_DISABLED_IGNORED,
  captchaBypassAllowed,
  captacaoSetting,
  convocacaoDddPrioritario,
  estoqueAlertaConfig,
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
    expect(captacaoSetting("convocacaoMaxPerHour", {})).toBe(60);
    expect(captacaoSetting("convocacaoIntervaloMs", {})).toBe(2000);
    expect(captacaoSetting("convocacaoCooldownDias", {})).toBe(7);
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

describe("estoqueAlertaConfig (ESTOQUE_ALERTA_*)", () => {
  it("padrões: desligado sem URL, 5 min, CRITICO, lembrete de 6 h", () => {
    expect(estoqueAlertaConfig({})).toEqual({
      webhookUrl: null,
      webhookSecret: undefined,
      intervalMs: 300_000,
      nivel: "CRITICO",
      repetirMs: 6 * 3_600_000,
      empresaId: 0,
    });
  });

  it("valores válidos são usados (0 h desliga o lembrete)", () => {
    const cfg = estoqueAlertaConfig({
      ESTOQUE_ALERTA_WEBHOOK_URL: " https://hook.example/x?token=abc ",
      ESTOQUE_ALERTA_WEBHOOK_SECRET: "s3gredo",
      ESTOQUE_ALERTA_INTERVAL_MS: "60000",
      ESTOQUE_ALERTA_NIVEL: "emergencia",
      ESTOQUE_ALERTA_REPETIR_HORAS: "0",
      ESTOQUE_ALERTA_EMPRESA_ID: "12",
    });
    expect(cfg).toEqual({
      webhookUrl: "https://hook.example/x?token=abc",
      webhookSecret: "s3gredo",
      intervalMs: 60_000,
      nivel: "EMERGENCIA",
      repetirMs: 0,
      empresaId: 12,
    });
  });

  it("URL não http(s), intervalo abaixo do mínimo e nível inválido => padrões, avisos sem valores", () => {
    const cfg = estoqueAlertaConfig({
      ESTOQUE_ALERTA_WEBHOOK_URL: "ftp://hook.example",
      ESTOQUE_ALERTA_INTERVAL_MS: "1000",
      ESTOQUE_ALERTA_NIVEL: "ALERTA",
    });
    expect(cfg.webhookUrl).toBeNull();
    expect(cfg.intervalMs).toBe(300_000);
    expect(cfg.nivel).toBe("CRITICO");
    const msgs = (console.warn as any).mock.calls.map((c: unknown[]) => String(c[0]));
    expect(msgs.some((m: string) => m.includes("ESTOQUE_ALERTA_NIVEL inválido"))).toBe(true);
    expect(msgs.join("\n")).not.toContain("ftp://");
  });

  it("ESTOQUE_ALERTA_EMPRESA_ID inválido (negativo/texto) => 0 (alerta desligado), com aviso", () => {
    expect(estoqueAlertaConfig({ ESTOQUE_ALERTA_EMPRESA_ID: "-3" }).empresaId).toBe(0);
    expect(estoqueAlertaConfig({ ESTOQUE_ALERTA_EMPRESA_ID: "abc" }).empresaId).toBe(0);
    const msgs = (console.warn as any).mock.calls.map((c: unknown[]) => String(c[0]));
    expect(msgs.some((m: string) => m.includes("ESTOQUE_ALERTA_EMPRESA_ID inválido"))).toBe(true);
  });
});

describe("convocação automática (HEMOVIDA_CONVOCACAO_AUTO / _DDD_PRIORITARIO)", () => {
  it("auto vem desligada por padrão; 1 liga; fora da faixa cai no padrão", () => {
    expect(captacaoSetting("convocacaoAuto", {})).toBe(0);
    expect(captacaoSetting("convocacaoAuto", { HEMOVIDA_CONVOCACAO_AUTO: "1" })).toBe(1);
    expect(captacaoSetting("convocacaoAuto", { HEMOVIDA_CONVOCACAO_AUTO: "2" })).toBe(0);
  });
  it("DDD prioritário: padrão 79, vazio desliga, inválido volta ao padrão, 2 dígitos aceitos", () => {
    expect(convocacaoDddPrioritario({})).toBe("79");
    expect(convocacaoDddPrioritario({ HEMOVIDA_CONVOCACAO_DDD_PRIORITARIO: "" })).toBe("");
    expect(convocacaoDddPrioritario({ HEMOVIDA_CONVOCACAO_DDD_PRIORITARIO: " 11 " })).toBe("11");
    expect(convocacaoDddPrioritario({ HEMOVIDA_CONVOCACAO_DDD_PRIORITARIO: "079" })).toBe("79");
    expect(convocacaoDddPrioritario({ HEMOVIDA_CONVOCACAO_DDD_PRIORITARIO: "ab" })).toBe("79");
  });
});
