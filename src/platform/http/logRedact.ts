/** Redação de segredos em linhas de log (o token do doador viaja no path das rotas públicas). */
const TOKEN_PATH_RE = /(\/api\/public\/captacao\/agendamentos\/)[^/?#\s]+/g;

export function redactSensitive(text: string): string {
  return text.replace(TOKEN_PATH_RE, "$1[redacted]");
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
