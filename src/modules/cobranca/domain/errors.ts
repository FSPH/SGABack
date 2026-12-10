/**
 * Erros de negócio da cobrança, sem acoplamento a HTTP: `kind` é mapeado para status na camada http
 * (validation 400, not_found 404, conflict 409, invalid 422, upstream 502, unavailable 503).
 */
export type CobrancaErrorKind = "validation" | "not_found" | "conflict" | "invalid" | "upstream" | "unavailable";

export class CobrancaError extends Error {
  constructor(
    readonly kind: CobrancaErrorKind,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CobrancaError";
  }
}

export const cobrancaError = {
  validation: (message = "Dados inválidos", code = "VALIDATION") => new CobrancaError("validation", code, message),
  notFound: (message = "Registro não encontrado") => new CobrancaError("not_found", "NOT_FOUND", message),
  conflict: (code: string, message: string) => new CobrancaError("conflict", code, message),
  invalid: (code: string, message: string) => new CobrancaError("invalid", code, message),
  /** O Stripe recusou ou falhou (a mensagem do Stripe nunca vai ao cliente). */
  upstream: (code = "STRIPE_ERROR", message = "Falha ao comunicar com o provedor de pagamento") => new CobrancaError("upstream", code, message),
  /** Integração desligada/sem chaves (COBRANCA_ENABLED=false ou STRIPE_* ausentes). */
  unavailable: (message = "Cobrança online indisponível no momento", code = "BILLING_UNAVAILABLE") => new CobrancaError("unavailable", code, message),
};

/** Falha de um provedor de pagamento (rede, 4xx/5xx, recusa). `code` é seguro para log/persistência (nunca a mensagem do provedor). */
export class GatewayError extends Error {
  constructor(
    readonly code: string,
    /** true = falha transitória (rede, 5xx, rate limit): vale tentar de novo. */
    readonly transitorio = false,
  ) {
    super(`gateway: ${code}`);
    this.name = "GatewayError";
  }
}

/** Assinatura (HMAC) do webhook ausente, inválida ou fora da tolerância de tempo: o corpo não é confiável. */
export class WebhookAssinaturaInvalidaError extends Error {
  constructor() {
    super("assinatura do webhook inválida");
    this.name = "WebhookAssinaturaInvalidaError";
  }
}
