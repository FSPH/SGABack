/**
 * Configuração da cobrança (ambiente). COBRANCA_ENABLED=false por padrão; BILLING_TIMEZONE (IANA) é o fuso em que se contam os dias de vencimento.
 * Na fatia 1 nada bloqueia ninguém (não há gate): a flag só é lida e registrada no boot. Chaves STRIPE_* entram com a integração.
 */
export interface CobrancaConfig {
  readonly enabled: boolean;
  readonly timezone: string;
}

export const DEFAULT_BILLING_TIMEZONE = "America/Sao_Paulo";

export function readCobrancaConfig(env: NodeJS.ProcessEnv = process.env): CobrancaConfig {
  const enabled = (env.COBRANCA_ENABLED ?? "").trim().toLowerCase() === "true";
  const timezone = env.BILLING_TIMEZONE?.trim() || DEFAULT_BILLING_TIMEZONE;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    throw new Error(`BILLING_TIMEZONE inválido: "${timezone}" (use um fuso IANA, ex.: America/Sao_Paulo)`);
  }
  return { enabled, timezone };
}
