/**
 * Porta de autenticação/autorização (Clean Architecture): o authMiddleware e o requirePermission falam só com estes tipos;
 * cada modo (`barramento` = SSO legado, `local` = módulo identidade) é um AuthProvider registrado na composição.
 * Sem tipos do Hono aqui: o provider recebe um AuthRequest mínimo e devolve um AuthResult.
 */

export type AuthMode = "local" | "barramento";

/** Quem é o chamador, de que empresa e o que pode. Imutável por requisição (c.get("auth")). */
export interface AuthContext {
  /** Id do usuário; null só no barramento quando o `user` validado não traz id numérico (nunca um id falso). */
  readonly userId: number | null;
  /** Empresa do usuário; null só para o super-admin (plataforma): sem contexto de tenant, o db() escopado falha fechado. */
  readonly empresaId: number | null;
  /** Chaves do catálogo já resolvidas. Vazio enquanto o provider usa `loadPermissions` (resolução sob demanda). */
  readonly permissions: ReadonlySet<string>;
  readonly isSuperAdmin: boolean;
  readonly displayName: string;
  readonly source: AuthMode;
  /**
   * Resolução sob demanda e memoizada (barramento: chamada cacheada por usuário, só nas rotas que pedem permissão).
   * Lança AuthUnavailableError quando a fonte de permissões está fora (=> 503, fail-closed).
   */
  readonly loadPermissions?: () => Promise<ReadonlySet<string>>;
}

/** Fonte de autenticação/permissões indisponível (rede/5xx): o guard responde 503 em vez de negar ou liberar. */
export class AuthUnavailableError extends Error {}

/** Subconjunto da requisição que um provider precisa (sem Hono). */
export interface AuthRequest {
  readonly method: string;
  /** URL absoluta da requisição. */
  readonly url: string;
  header(name: string): string | undefined;
  /** Corpo em texto (clone: não consome a requisição). */
  bodyText(): Promise<string>;
  /**
   * Handshake WebSocket? Providers que auditam por path (ex.: barramento) devem pular a checagem de
   * `url_api` — `/ws` não é um path de API reconhecido e seria rejeitado com 403.
   */
  readonly isWebSocket?: boolean;
}

/** Header a devolver na resposta (ex.: x-new-token, Set-Cookie renovado pelo barramento). */
export interface ResponseHeader {
  readonly name: string;
  readonly value: string;
  readonly append?: boolean;
}

export type AuthResult =
  | {
      kind: "ok";
      context: AuthContext;
      headers?: readonly ResponseHeader[];
      /** Chaves extras do contexto Hono mantidas por compatibilidade (user, authToken, requestId, barraURL...). */
      contextVars?: Readonly<Record<string, unknown>>;
      /** Chamado depois que a rota respondeu (auditoria). Não deve lançar. */
      afterResponse?: (info: { status: number }) => void;
    }
  | { kind: "unauthenticated"; message: string; status?: number; headers?: readonly ResponseHeader[] }
  | { kind: "unavailable"; message?: string; headers?: readonly ResponseHeader[] };

export interface AuthProvider {
  readonly mode: AuthMode;
  authenticate(req: AuthRequest): Promise<AuthResult>;
  /**
   * A requisição traz a credencial deste modo (cookie)? Usado pelo handshake do WebSocket para separar o cliente ANÔNIMO
   * (painel/totem, sem cookie) do autenticado (credencial inválida => recusa). Ausente => sempre anônimo.
   */
  hasCredentials?(req: AuthRequest): boolean;
}

export const DEFAULT_AUTH_MODE: AuthMode = "barramento";

const providers = new Map<AuthMode, AuthProvider>();

export function registerAuthProvider(provider: AuthProvider): void {
  providers.set(provider.mode, provider);
}

/** Modo configurado em AUTH_MODE (padrão `barramento`). Valor desconhecido lança: nunca cai num modo diferente do pedido. */
export function getAuthMode(env: NodeJS.ProcessEnv = process.env): AuthMode {
  const raw = env.AUTH_MODE?.trim().toLowerCase();
  if (!raw) return DEFAULT_AUTH_MODE;
  if (raw === "local" || raw === "barramento") return raw;
  throw new Error(`AUTH_MODE inválido: "${env.AUTH_MODE}" (use "local" ou "barramento")`);
}

/** Provider do modo ativo; lança se o modo não tiver provider registrado. */
export function getAuthProvider(): AuthProvider {
  const mode = getAuthMode();
  const provider = providers.get(mode);
  if (!provider) throw new Error(`Nenhum AuthProvider registrado para AUTH_MODE=${mode}`);
  return provider;
}

/** Uso em testes. */
export function clearAuthProviders(): void {
  providers.clear();
}
