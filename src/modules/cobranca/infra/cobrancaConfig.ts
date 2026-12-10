/**
 * Configuração da cobrança (ambiente). COBRANCA_ENABLED=false por padrão; BILLING_TIMEZONE (IANA) é o fuso em que se contam os dias de vencimento.
 * Stripe: STRIPE_SECRET_KEY (sk_test_/sk_live_; `livemode` deriva do prefixo), STRIPE_WEBHOOK_SECRET (whsec_...) e BILLING_PUBLIC_BASE_URL
 * (origem pública do front: success/cancel/return do Checkout e do Portal). `readCobrancaConfig` só lê; `assertCobrancaConfig` (boot) valida.
 * Segredos nunca são logados nem devolvidos em mensagens de erro.
 */
export interface CobrancaConfig {
  readonly enabled: boolean;
  readonly timezone: string;
  readonly stripeSecretKey: string | null;
  readonly stripeWebhookSecret: string | null;
  /** Sem barra final. */
  readonly publicBaseUrl: string | null;
  /** Derivado do prefixo da chave; null sem chave. */
  readonly livemode: boolean | null;
}

export const DEFAULT_BILLING_TIMEZONE = "America/Sao_Paulo";

const CHAVE_STRIPE_RE = /^(sk|rk)_(test|live)_[A-Za-z0-9]{8,}$/;
const WEBHOOK_SECRET_RE = /^whsec_[A-Za-z0-9+/=_-]{8,}$/;

const texto = (v: string | undefined): string | null => v?.trim() || null;

export function livemodeDaChave(chave: string | null): boolean | null {
  if (!chave) return null;
  return chave.includes("_live_");
}

export function readCobrancaConfig(env: NodeJS.ProcessEnv = process.env): CobrancaConfig {
  const enabled = (env.COBRANCA_ENABLED ?? "").trim().toLowerCase() === "true";
  const timezone = env.BILLING_TIMEZONE?.trim() || DEFAULT_BILLING_TIMEZONE;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    throw new Error(`BILLING_TIMEZONE inválido: "${timezone}" (use um fuso IANA, ex.: America/Sao_Paulo)`);
  }
  const stripeSecretKey = texto(env.STRIPE_SECRET_KEY);
  return {
    enabled, timezone, stripeSecretKey, stripeWebhookSecret: texto(env.STRIPE_WEBHOOK_SECRET),
    publicBaseUrl: texto(env.BILLING_PUBLIC_BASE_URL)?.replace(/\/+$/, "") ?? null, livemode: livemodeDaChave(stripeSecretKey),
  };
}

export class CobrancaConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CobrancaConfigError";
  }
}

/**
 * Checagem de boot: (1) chave sk_live_ fora de NODE_ENV=production aborta (evita cobrar de verdade em dev/homologação);
 * (2) COBRANCA_ENABLED=true exige as três variáveis e formatos válidos. Desligada, só valida o que estiver preenchido.
 */
export function assertCobrancaConfig(env: NodeJS.ProcessEnv = process.env): CobrancaConfig {
  const config = readCobrancaConfig(env);
  const { stripeSecretKey: chave, stripeWebhookSecret: whsec, publicBaseUrl: base } = config;
  if (chave && !CHAVE_STRIPE_RE.test(chave)) throw new CobrancaConfigError("STRIPE_SECRET_KEY inválida (esperado sk_test_... ou sk_live_...)");
  if (config.livemode && env.NODE_ENV !== "production") throw new CobrancaConfigError("STRIPE_SECRET_KEY de produção (sk_live_) só é aceita com NODE_ENV=production");
  if (whsec && !WEBHOOK_SECRET_RE.test(whsec)) throw new CobrancaConfigError("STRIPE_WEBHOOK_SECRET inválido (esperado whsec_...)");
  if (base) {
    let url: URL;
    try {
      url = new URL(base);
    } catch {
      throw new CobrancaConfigError("BILLING_PUBLIC_BASE_URL inválida (use a origem pública do front, ex.: https://sga.exemplo.com.br)");
    }
    if (url.protocol !== "https:" && !(url.protocol === "http:" && env.NODE_ENV !== "production")) {
      throw new CobrancaConfigError("BILLING_PUBLIC_BASE_URL deve usar https (http só fora de produção)");
    }
  }
  if (config.enabled) {
    const faltando = [!chave && "STRIPE_SECRET_KEY", !whsec && "STRIPE_WEBHOOK_SECRET", !base && "BILLING_PUBLIC_BASE_URL"].filter(Boolean);
    if (faltando.length) throw new CobrancaConfigError(`COBRANCA_ENABLED=true exige ${faltando.join(", ")}`);
  }
  return config;
}
