/**
 * Helpers compartilhados de comunicação com o barramento de autenticação (SSO).
 * Usados pelo authMiddleware (HTTP), pelo requirePermission e pela autenticação do WebSocket.
 */

/** Extrai o `auth_token` de um header Cookie. */
export function getTokenFromCookie(cookieHeader: string | null | undefined): string | undefined {
  if (!cookieHeader) return undefined;

  const authCookie = cookieHeader
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("auth_token="));

  return authCookie?.slice("auth_token=".length) || undefined;
}

/** Caracteres aceitos em um token (JWT/opaco): impede injeção de `;`/CRLF no header Cookie. */
const TOKEN_PATTERN = /^[A-Za-z0-9._~+/=-]+$/;

export function isValidToken(token: unknown): token is string {
  return typeof token === "string" && token.length > 0 && TOKEN_PATTERN.test(token);
}

/** Timeout das chamadas ao barramento (ms). */
export const BARRAMENTO_TIMEOUT_MS = 5000;

/** `fetch` ao barramento com timeout, sempre autenticado pelo cookie `auth_token` do usuário. */
export function fetchBarramento(url: string, token: string, init: RequestInit = {}): Promise<Response> {
  if (!isValidToken(token)) return Promise.reject(new Error("Token em formato inválido"));
  return fetch(url, {
    method: "GET",
    ...init,
    headers: { Cookie: `auth_token=${token}`, ...(init.headers as Record<string, string> | undefined) },
    signal: AbortSignal.timeout(BARRAMENTO_TIMEOUT_MS),
  });
}

/** Base URL do barramento (sem barra final) ou undefined quando não configurada. */
export function getBarramentoBaseUrl(): string | undefined {
  const url = process.env.URL_AUTH_BARRAMENTO;
  return url ? url.replace(/\/+$/, "") : undefined;
}

/**
 * Chama `GET /auth/validar` do barramento com o token. `extraHeaders` permite ao
 * authMiddleware anexar os headers de auditoria. Lança se a URL não estiver configurada
 * ou em erro de rede.
 */
export async function requestBarramentoValidation(
  token: string,
  extraHeaders: Record<string, string> = {}
): Promise<Response> {
  const base = getBarramentoBaseUrl();
  if (!base) throw new Error("URL_AUTH_BARRAMENTO is not defined");

  return fetchBarramento(`${base}/auth/validar`, token, {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-cache",
      ...extraHeaders,
    },
  });
}
