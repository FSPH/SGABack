/**
 * CAPTCHA (Cloudflare Turnstile) do POST público de agendamento nos modos SEM confirmação por e-mail (sem a
 * barreira do double opt-in, é o que freia robôs). Verificação server-side em
 * https://challenges.cloudflare.com/turnstile/v0/siteverify com o segredo CAPTACAO_CAPTCHA_SECRET.
 *
 * - Segredo ausente: 503 CAPTCHA_UNAVAILABLE (fail-closed, em qualquer NODE_ENV, inclusive indefinido). Única exceção:
 *   opt-in explícito CAPTACAO_CAPTCHA_DISABLED=true com NODE_ENV development/test (aviso no log); em produção é ignorado.
 * - Token ausente/malformado: 400 CAPTCHA_FAILED; rejeitado pelo provedor: 403 CAPTCHA_FAILED.
 * - Provedor fora do ar, timeout ou resposta inválida: 503 CAPTCHA_UNAVAILABLE (fail-closed, sem liberar o pedido).
 * - O token e o segredo nunca vão para o log nem para a resposta. O IP enviado é o do cliente já resolvido
 *   (clientIp), nunca o do proxy.
 */
import { CAPTCHA_TOKEN_MAX } from "../domain/captacao.ts";
import { captchaBypassAllowed } from "../application/captacaoConfig.ts";
import { CaptacaoError } from "../application/captacaoErrors.ts";

export const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export const CAPTCHA_TIMEOUT_MS = 3000;

export type CaptchaFetch = (url: string, init: { method: "POST"; body: URLSearchParams; signal: AbortSignal }) => Promise<{
  ok: boolean;
  json(): Promise<unknown>;
}>;

export type CaptchaOptions = {
  env?: NodeJS.ProcessEnv;
  /** Injetável (testes). Padrão: fetch global. */
  fetchImpl?: CaptchaFetch;
  timeoutMs?: number;
};

const CAPTCHA_FAILED = (status: 400 | 403 = 403) =>
  new CaptacaoError(status, "CAPTCHA_FAILED", "Não foi possível validar o desafio de segurança; tente novamente");
const CAPTCHA_UNAVAILABLE = () =>
  new CaptacaoError(503, "CAPTCHA_UNAVAILABLE", "Agendamento indisponível no momento");

let warnedNoSecret = false;


/** Testes: volta a emitir o aviso de segredo ausente. */
export function resetCaptchaWarning() {
  warnedNoSecret = false;
}

/** Verifica o token do Turnstile; lança CaptacaoError (CAPTCHA_FAILED / CAPTCHA_UNAVAILABLE) se não passar. */
export async function verifyCaptcha(token: unknown, clientIp: string | null, opts: CaptchaOptions = {}): Promise<void> {
  const env = opts.env ?? process.env;
  const secret = env.CAPTACAO_CAPTCHA_SECRET?.trim();
  if (!secret) {
    if (captchaBypassAllowed(env)) {
      if (!warnedNoSecret) {
        warnedNoSecret = true;
        console.warn("[captacao] CAPTACAO_CAPTCHA_DISABLED=true: CAPTCHA não verificado (somente desenvolvimento/teste)");
      }
      return;
    }
    console.error("[captacao] CAPTACAO_CAPTCHA_SECRET ausente: agendamento sem confirmação por e-mail indisponível");
    throw CAPTCHA_UNAVAILABLE();
  }
  if (typeof token !== "string" || token.length === 0 || token.length > CAPTCHA_TOKEN_MAX) throw CAPTCHA_FAILED(400);

  const body = new URLSearchParams({ secret, response: token });
  if (clientIp) body.set("remoteip", clientIp);
  const doFetch = opts.fetchImpl ?? (fetch as unknown as CaptchaFetch);
  let result: unknown;
  try {
    const res = await doFetch(TURNSTILE_VERIFY_URL, {
      method: "POST",
      body,
      signal: AbortSignal.timeout(opts.timeoutMs ?? CAPTCHA_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error("status");
    result = await res.json();
  } catch {
    // Sem detalhe do erro: a mensagem do fetch pode carregar a URL/corpo da requisição.
    console.error("[captacao] falha ao consultar o provedor de CAPTCHA");
    throw CAPTCHA_UNAVAILABLE();
  }
  if (typeof result !== "object" || result === null || typeof (result as { success?: unknown }).success !== "boolean") {
    console.error("[captacao] resposta inválida do provedor de CAPTCHA");
    throw CAPTCHA_UNAVAILABLE();
  }
  if ((result as { success: boolean }).success !== true) throw CAPTCHA_FAILED(403);
}
