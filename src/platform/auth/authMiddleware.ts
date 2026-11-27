import type { Context, Next } from "hono";
import { randomBytes } from "crypto";
import { Buffer } from "buffer";
import { getBarramentoBaseUrl, getTokenFromCookie, isValidToken, requestBarramentoValidation } from "./barramento.ts";

type BarramentoUser = Record<string, unknown> & {
  user?: string;
  username?: string;
};

function getRequestPath(url: string): string {
  const parsedUrl = new URL(url);
  return `${parsedUrl.pathname}${parsedUrl.search}`;
}

function getSetCookieHeaders(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const rawCookies = headers.getSetCookie?.();

  if (rawCookies && rawCookies.length > 0) {
    return rawCookies;
  }

  const singleCookie = response.headers.get("set-cookie");
  return singleCookie ? [singleCookie] : [];
}

async function readErrorMessage(response: Response): Promise<string | undefined> {
  try {
    const payload = await response.json();
    if (payload && typeof payload === "object" && "message" in payload) {
      const message = (payload as { message?: unknown }).message;
      return typeof message === "string" ? message : undefined;
    }
  } catch {
    return undefined;
  }

  return undefined;
}

/**
 * Rotas de alta frequência sem valor de auditoria (sinal técnico, não ação de negócio).
 * Continuam autenticadas; só não geram registro no barramento.
 */
const AUDIT_EXCLUDED_PATHS = [/^\/api\/operator\/rooms\/\d+\/heartbeat$/];

function isAuditExcluded(url: string): boolean {
  const { pathname } = new URL(url);
  return AUDIT_EXCLUDED_PATHS.some((pattern) => pattern.test(pathname));
}

/**
 * Rotas cujo corpo NUNCA sai do SGA (nem no header x-original-body da validação nem no originalBody da
 * auditoria do barramento): o admin da Captação recebe dados pessoais e de saúde (CPF/e-mail da busca por
 * titular, textos de consentimento, presença). O barramento continua recebendo método, URL e usuário.
 */
const BODY_REDACTED_PATHS = [/^\/api\/admin\/captacao(?:\/|$)/];
export const REDACTED_BODY = "[Corpo omitido: dados pessoais]";

function isBodyRedacted(url: string): boolean {
  const { pathname } = new URL(url);
  return BODY_REDACTED_PATHS.some((pattern) => pattern.test(pathname));
}

/** Corpo máximo (bytes) aceito para leitura/auditoria; acima disso responde 413. */
const MAX_BODY_BYTES = 1024 * 1024;

export default async function authMiddleware(c: Context, next: Next) {
  if ((c.get("authValidated") as boolean | undefined) === true) {
    return next();
  }

  const authCookie = getTokenFromCookie(c.req.header("cookie"));
  const authHeader = c.req.header("authorization");
  const token = authCookie || authHeader?.split(" ")[1];

  if (!token) {
    return c.json({ message: "No token provided" }, 401);
  }

  if (!isValidToken(token)) {
    return c.json({ message: "Token inválido" }, 401);
  }

  // Bypass apenas em ambiente de teste; em qualquer outro ambiente o token é validado no barramento.
  if (token === "test-token" && process.env.NODE_ENV === "test") {
    c.set("user", { user: "test", username: "test" });
    c.set("authValidated", true);
    return next();
  }


  const requestId = `${Date.now()}_${randomBytes(4).toString("hex")}`;
  const authBarramentoUrl = getBarramentoBaseUrl();

  if (!authBarramentoUrl) {
    console.error(`[AuthMiddleware] ID: ${requestId} | URL_AUTH_BARRAMENTO is not defined`);
    return c.json({ message: "Serviço de autenticação indisponível." }, 503);
  }

  const barramentoAuditUrl = `${authBarramentoUrl}/auth/auditoria/confirmar`;
  const urlApi = getRequestPath(c.req.url);

  const declaredLength = Number(c.req.header("content-length"));
  const isMultipart = (c.req.header("content-type") || "").includes("multipart/form-data");
  if (!isMultipart && Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return c.json({ message: "Corpo da requisição excede o limite de 1MB" }, 413);
  }

  try {
    const contentType = c.req.header("content-type") || "";
    let originalBody = "";
    
    // Evita ler arquivos gigantes de multipart/form-data para não estourar os limites de Header HTTP (Erro 431)
    if (isBodyRedacted(c.req.url)) {
      originalBody = REDACTED_BODY;
    } else if (contentType.includes("multipart/form-data")) {
      originalBody = "[Upload de arquivo - Ignorado na auditoria]";
    } else {
      originalBody = await c.req.raw.clone().text();
      if (originalBody.length > 8000) {
        originalBody = originalBody.substring(0, 8000) + "... [truncado por excesso de tamanho]";
      }
    }

    const encodedBody = Buffer.from(originalBody, 'utf-8').toString('base64');

    const response = await requestBarramentoValidation(token, {
      url_api: urlApi,
      "x-original-method": c.req.method,
      "x-original-body": encodedBody,
      "x-request-id": requestId,
      "User-Agent": c.req.header("user-agent") || "",
    });

    const newToken = response.headers.get("x-new-token");
    if (newToken) {
      c.header("x-new-token", newToken);
      c.header("Access-Control-Expose-Headers", "x-new-token");
    }

    const setCookieHeaders = getSetCookieHeaders(response);
    for (const setCookieHeader of setCookieHeaders) {
      c.header("Set-Cookie", setCookieHeader, { append: true });
    }

    if (response.status !== 200) {
      const errorMessage = (await readErrorMessage(response)) || "Token inválido";
      console.error(`[AuthMiddleware] ID: ${requestId} | Erro: ${response.status}`);
      return c.json({ message: errorMessage }, response.status as any);
    }

    const data = (await response.json()) as { user?: BarramentoUser };

    c.set("user", data.user);
    c.set("authValidated", true);
    c.set("requestId", requestId);
    c.set("barraURL", barramentoAuditUrl);
    c.set("authToken", token);

    await next();

    const finalStatus = c.res.status;
    const method = c.req.method;
    const username = data.user?.user || data.user?.username;

    if (
      ["POST", "PATCH", "DELETE"].includes(method) &&
      finalStatus >= 200 &&
      finalStatus < 300 &&
      !isAuditExcluded(c.req.url)
    ) {
      void fetch(barramentoAuditUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `auth_token=${token}`,
        },
        body: JSON.stringify({
          requestId,
          finalStatus,
          method,
          url_api: urlApi,
          username,
          originalBody,
        }),
      }).catch((auditError) => {
        const message = auditError instanceof Error ? auditError.message : String(auditError);
        console.error(`[AuthMiddleware] ID: ${requestId} | Falha ao enviar auditoria: ${message}`);
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[AuthMiddleware] ID: ${requestId} | Erro de comunicação: ${message}`);
    return c.json({ message: "Serviço de autenticação indisponível." }, 503);
  }
}