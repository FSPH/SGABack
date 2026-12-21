/**
 * Redação de segredos em linhas de log (inclui chaves e segredos do Stripe): o token do doador viaja no path das rotas públicas; o código curto do convite
 * (/convite-curto/<code>) leva ao token do convite (na raiz ou sob /e/<empresa>/); o token do link da convocação por WhatsApp viaja no path
 * (/e/<empresa>/convocacao/<token>, devolve nome/telefone/nascimento do doador); o token do convite viaja na query `?c=` das rotas públicas da Captação.
 */
const TOKEN_PATH_RE = /(\/api\/public\/captacao\/(?:e\/[^/?#\s]+\/)?(?:agendamentos|convite-curto|convocacao)\/)[^/?#\s]+/g;
const INVITE_QUERY_RE = /(\/api\/public\/captacao\/[^\s?#]*\?(?:[^\s#]*&)?c=)[^&#\s]*/g;

/** `?busca=` (listagens administrativas: pode ser nome/e-mail de usuário ou doador digitado na tela). */
const BUSCA_QUERY_RE = /([?&]busca=)[^&#\s]*/g;

/** Segredos do Stripe: chaves (sk_/rk_/pk_), segredo de webhook (whsec_) e atribuições `STRIPE_*=valor` coladas num log. */
const STRIPE_KEY_RE = /\b(?:[sr]k|pk)_(?:test|live)_[A-Za-z0-9]+/g;
const STRIPE_WEBHOOK_SECRET_RE = /\bwhsec_[A-Za-z0-9+/=_-]+/g;
const STRIPE_ENV_RE = /\b(STRIPE_[A-Z_]+\s*[=:]\s*)[^\s,;]+/g;

/** Webhook da Evolution: o segredo compartilhado pode viajar em `?token=`; a querystring inteira da rota é redigida. */
const EVOLUTION_WEBHOOK_QUERY_RE = /(\/api\/webhooks\/evolution[^\s?#]*\?)[^\s#]*/g;

export function redactSensitive(text: string): string {
  return text
    .replace(EVOLUTION_WEBHOOK_QUERY_RE, "$1[redacted]")
    .replace(TOKEN_PATH_RE, "$1[redacted]")
    .replace(INVITE_QUERY_RE, "$1[redacted]")
    .replace(BUSCA_QUERY_RE, "$1[redacted]")
    .replace(STRIPE_ENV_RE, "$1[redacted]")
    .replace(STRIPE_KEY_RE, "[redacted]")
    .replace(STRIPE_WEBHOOK_SECRET_RE, "[redacted]");
}

/** Função de impressão para o `logger()` do Hono com redação aplicada. */
export function redactedPrint(message: string, ...rest: string[]) {
  console.log(redactSensitive(message), ...rest.map(redactSensitive));
}

/**
 * Código seguro de um erro para log/persistência: só `code` (formato de constante, ex.: EAUTH, P2002)
 * e `responseCode` numérico (SMTP). Nunca a mensagem, que pode carregar e-mail/valores do doador.
 */
export function safeErrorCode(err: unknown, fallback = "ERROR"): string {
  const e = (err ?? {}) as { code?: unknown; responseCode?: unknown };
  const code = typeof e.code === "string" && /^[A-Z][A-Z0-9_]{0,31}$/.test(e.code) ? e.code : fallback;
  const response = typeof e.responseCode === "number" && Number.isInteger(e.responseCode) ? ` ${e.responseCode}` : "";
  return `${code}${response}`;
}
