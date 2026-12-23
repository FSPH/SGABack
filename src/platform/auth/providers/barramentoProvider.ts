/**
 * AuthProvider do modo `barramento` (SSO legado, padrão): valida o token no barramento (com os headers de auditoria), repassa
 * x-new-token/Set-Cookie, audita mutações e traduz os LINKS DE MENU do usuário em chaves do catálogo de permissões.
 * Todo usuário pertence à empresa Padrão (slug 'padrao', resolvida por slug com cache curto): o barramento não conhece tenants.
 */
import { randomBytes } from "crypto";
import { Buffer } from "buffer";
import { getBarramentoBaseUrl, getTokenFromCookie, isValidToken, requestBarramentoValidation } from "../barramento.ts";
import { getUserIdFromUser } from "../operatorId.ts";
import {
  AuthUnavailableError,
  type AuthContext,
  type AuthProvider,
  type AuthRequest,
  type AuthResult,
  type ResponseHeader,
} from "../authPort.ts";
import { listPermissions, type RegisteredPermission } from "../permissionRegistry.ts";
import { resolveActiveEmpresaBySlug } from "../../tenant/empresaResolver.ts";
import { ADMIN_ROUTES, BarramentoUnavailableError, loadAppLinks, type AppLinks } from "./barramentoPermissions.ts";

// ── Rota do barramento -> chaves do catálogo ─────────────────────────────────

/** Links de menu da Captação (gestão; `/capitacao` é o alias histórico) e do nível atendimento (check-in do dia). */
const CAPTACAO_ROUTES = ["/captacao", "/capitacao"];
const CAPTACAO_ATENDIMENTO_ROUTES = ["/captacao/atendimento", "/capitacao/atendimento"];
/** Rota granular de gestão de campanhas: concede só `captacao.campanhas.gerir` + `captacao.atendimento`. */
const CAPTACAO_CAMPANHAS_ROUTES = ["/captacao/campanhas", "/capitacao/campanhas"];
const CAPTACAO_CAMPANHAS_KEY = "captacao.campanhas.gerir";

/** Qualquer link da aplicação: telas de operação e leituras de referência (allowlist não-admin de /api/admin). */
const APP_ACCESS_KEYS = ["app.acessar", "chamada.operar", "chamada.fila.ler", "admin.referencias.ler"];
/** Recepção: liberada a quem tem a Captação (qualquer nível) ou é administrador. */
const RECEPCAO_KEY = "chamada.recepcao";
/** `/admin`: todo o catálogo administrativo + a Captação inteira (o admin sempre teve acesso de gestão a ela). */
const ADMIN_PREFIXES = ["admin.", "cadastros.", "dispositivos.", "sistema.", "analytics.", "acompanhamento.", "captacao."];
/** `/captacao`: só as chaves da Captação (não inclui sistema.consentimento.gerir: continua só do admin). */
const CAPTACAO_PREFIX = "captacao.";
const CAPTACAO_ATENDIMENTO_KEY = "captacao.atendimento";

/**
 * Traduz os links da aplicação do usuário nas chaves do catálogo (somente as registradas; nunca `platformOnly`).
 * Sem nenhum link da aplicação => nenhuma permissão (fail-closed).
 */
export function mapLinksToPermissions(links: Pick<AppLinks, "hasAppLink" | "routes">, catalog: readonly RegisteredPermission[]): ReadonlySet<string> {
  const granted = new Set<string>();
  if (!links.hasAppLink) return granted;

  const keys = catalog.filter((p) => !p.platformOnly).map((p) => p.key);
  const has = (routes: readonly string[]) => routes.some((r) => links.routes.has(r));
  const grant = (predicate: (key: string) => boolean) => keys.filter(predicate).forEach((k) => granted.add(k));

  grant((k) => APP_ACCESS_KEYS.includes(k));
  if (has(ADMIN_ROUTES)) {
    grant((k) => ADMIN_PREFIXES.some((p) => k.startsWith(p)) || k === RECEPCAO_KEY);
  }
  if (has(CAPTACAO_ROUTES)) {
    grant((k) => k.startsWith(CAPTACAO_PREFIX) || k === RECEPCAO_KEY);
  }
  if (has(CAPTACAO_ATENDIMENTO_ROUTES)) {
    grant((k) => k === CAPTACAO_ATENDIMENTO_KEY || k === RECEPCAO_KEY);
  }
  if (has(CAPTACAO_CAMPANHAS_ROUTES)) {
    grant((k) => k === CAPTACAO_CAMPANHAS_KEY || k === CAPTACAO_ATENDIMENTO_KEY || k === RECEPCAO_KEY);
  }
  return granted;
}

// ── Empresa Padrão (modo barramento) ─────────────────────────────────────────

/** Slug da empresa que recebe todos os usuários do barramento (criada no backfill da migration 20261214000002). */
export const PADRAO_EMPRESA_SLUG = "padrao";
const PADRAO_CACHE_TTL_MS = 60_000;
let padraoCache: { id: number; expiresAt: number } | null = null;

/** Id da empresa Padrão ATIVA (cache de 60s: desativá-la passa a valer em até 1 min). null = inexistente/inativa. Erro de DB propaga. */
export async function resolvePadraoEmpresaId(): Promise<number | null> {
  if (padraoCache && padraoCache.expiresAt > Date.now()) return padraoCache.id;
  const id = await resolveActiveEmpresaBySlug(PADRAO_EMPRESA_SLUG);
  padraoCache = id === null ? null : { id, expiresAt: Date.now() + PADRAO_CACHE_TTL_MS };
  return id;
}

/** Uso em testes. */
export function clearPadraoEmpresaCache(): void {
  padraoCache = null;
}

// ── Autenticação ─────────────────────────────────────────────────────────────

type BarramentoUser = Record<string, unknown> & { user?: string; username?: string; name?: string; nome?: string };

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

/** Métodos que alteram estado (PUT incluso: ex. telefone do doador do Hemovida); GET/HEAD/OPTIONS não geram auditoria. */
const AUDITED_METHODS = ["POST", "PUT", "PATCH", "DELETE"];
const NO_PERMISSIONS: ReadonlySet<string> = new Set();

function buildContext(token: string, user: BarramentoUser | undefined, userAgent: string | undefined, empresaId: number): AuthContext {
  let memo: Promise<ReadonlySet<string>> | undefined;
  const resolve = async (): Promise<ReadonlySet<string>> => {
    try {
      return mapLinksToPermissions(await loadAppLinks(token, user, userAgent), listPermissions());
    } catch (e) {
      if (e instanceof BarramentoUnavailableError) throw new AuthUnavailableError(e.message);
      throw e;
    }
  };
  return {
    userId: getUserIdFromUser(user),
    empresaId,
    permissions: NO_PERMISSIONS,
    isSuperAdmin: false,
    displayName: String(user?.name ?? user?.nome ?? user?.user ?? user?.username ?? ""),
    source: "barramento",
    loadPermissions: () => (memo ??= resolve()),
  };
}

/** Empresa Padrão ou o AuthResult de recusa (fail-closed: sem empresa ativa ninguém entra; DB fora => indisponível). */
async function padraoEmpresaOrReject(): Promise<number | AuthResult> {
  try {
    const id = await resolvePadraoEmpresaId();
    return id ?? { kind: "unauthenticated", status: 403, message: "Empresa indisponível" };
  } catch (e) {
    console.error(`[AuthMiddleware] falha ao resolver a empresa Padrão: ${e instanceof Error ? e.message : String(e)}`);
    return { kind: "unavailable" };
  }
}

async function authenticate(req: AuthRequest): Promise<AuthResult> {
  const authCookie = getTokenFromCookie(req.header("cookie"));
  const authHeader = req.header("authorization");
  const token = authCookie || authHeader?.split(" ")[1];

  if (!token) return { kind: "unauthenticated", message: "No token provided" };
  if (!isValidToken(token)) return { kind: "unauthenticated", message: "Token inválido" };

  // Bypass apenas em ambiente de teste; em qualquer outro ambiente o token é validado no barramento.
  if (token === "test-token" && process.env.NODE_ENV === "test") {
    const user = { user: "test", username: "test" };
    const empresa = await padraoEmpresaOrReject();
    if (typeof empresa !== "number") return empresa;
    return { kind: "ok", context: buildContext(token, user, undefined, empresa), contextVars: { user } };
  }

  const requestId = `${Date.now()}_${randomBytes(4).toString("hex")}`;
  const authBarramentoUrl = getBarramentoBaseUrl();

  if (!authBarramentoUrl) {
    console.error(`[AuthMiddleware] ID: ${requestId} | URL_AUTH_BARRAMENTO is not defined`);
    return { kind: "unavailable" };
  }

  const barramentoAuditUrl = `${authBarramentoUrl}/auth/auditoria/confirmar`;
  const urlApi = req.isWebSocket ? undefined : getRequestPath(req.url);

  const declaredLength = Number(req.header("content-length"));
  const contentType = req.header("content-type") || "";
  const isMultipart = contentType.includes("multipart/form-data");
  if (!isMultipart && Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return { kind: "unauthenticated", status: 413, message: "Corpo da requisição excede o limite de 1MB" };
  }

  try {
    let originalBody = "";

    // Evita ler arquivos gigantes de multipart/form-data para não estourar os limites de Header HTTP (Erro 431)
    if (isBodyRedacted(req.url)) {
      originalBody = REDACTED_BODY;
    } else if (isMultipart) {
      originalBody = "[Upload de arquivo - Ignorado na auditoria]";
    } else {
      originalBody = await req.bodyText();
      if (originalBody.length > 8000) {
        originalBody = originalBody.substring(0, 8000) + "... [truncado por excesso de tamanho]";
      }
    }

    const encodedBody = Buffer.from(originalBody, "utf-8").toString("base64");

    const userAgent = req.header("user-agent") || "";
    const response = await requestBarramentoValidation(token, {
      ...(urlApi ? { url_api: urlApi } : {}),
      "x-original-method": req.method,
      "x-original-body": encodedBody,
      "x-request-id": requestId,
      "User-Agent": userAgent,
    });

    const headers: ResponseHeader[] = [];
    const newToken = response.headers.get("x-new-token");
    if (newToken) {
      headers.push({ name: "x-new-token", value: newToken });
      headers.push({ name: "Access-Control-Expose-Headers", value: "x-new-token" });
    }
    for (const setCookie of getSetCookieHeaders(response)) {
      headers.push({ name: "Set-Cookie", value: setCookie, append: true });
    }

    if (response.status !== 200) {
      const errorMessage = (await readErrorMessage(response)) || "Token inválido";
      console.error(`[AuthMiddleware] ID: ${requestId} | Erro: ${response.status}`);
      return { kind: "unauthenticated", status: response.status, message: errorMessage, headers };
    }

    const data = (await response.json()) as { user?: BarramentoUser };
    const username = data.user?.user || data.user?.username;
    const empresa = await padraoEmpresaOrReject();
    if (typeof empresa !== "number") return { ...empresa, headers };

    return {
      kind: "ok",
      context: buildContext(token, data.user, userAgent || undefined, empresa),
      headers,
      contextVars: { user: data.user, requestId, barraURL: barramentoAuditUrl, authToken: token },
      afterResponse: ({ status }) => {
        if (!AUDITED_METHODS.includes(req.method) || status < 200 || status >= 300 || isAuditExcluded(req.url)) return;
        void fetch(barramentoAuditUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `auth_token=${token}` },
          body: JSON.stringify({ requestId, finalStatus: status, method: req.method, url_api: urlApi, username, originalBody }),
        }).catch((auditError) => {
          const message = auditError instanceof Error ? auditError.message : String(auditError);
          console.error(`[AuthMiddleware] ID: ${requestId} | Falha ao enviar auditoria: ${message}`);
        });
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[AuthMiddleware] ID: ${requestId} | Erro de comunicação: ${message}`);
    return { kind: "unavailable" };
  }
}

export const barramentoProvider: AuthProvider = {
  mode: "barramento",
  authenticate,
  hasCredentials: (req) => !!getTokenFromCookie(req.header("cookie")),
};
