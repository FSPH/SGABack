import type { Context, MiddlewareHandler } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";
import { networkKey } from "./ipNetwork.ts";

/**
 * Rate limit em memória com janela deslizante (log de timestamps por chave).
 * Processo único: em múltiplas réplicas cada uma conta separado (aceito para o volume atual).
 * Teto de chaves: ao lotar, remove as expiradas e, se ainda cheio, a mais antiga (ordem de inserção),
 * para que um flood de chaves distintas não esgote a memória.
 */
export type RateLimitDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export type RateLimiterOptions = {
  windowMs: number;
  max: number;
  maxKeys?: number;
  now?: () => number;
};

export type RateLimiter = {
  hit(key: string): RateLimitDecision;
  reset(): void;
  readonly size: number;
};

const DEFAULT_MAX_KEYS = 10_000;

export function createRateLimiter({ windowMs, max, maxKeys = DEFAULT_MAX_KEYS, now = Date.now }: RateLimiterOptions): RateLimiter {
  const hits = new Map<string, number[]>();

  const prune = (list: number[], t: number) => {
    let i = 0;
    while (i < list.length && list[i] <= t - windowMs) i++;
    if (i) list.splice(0, i);
  };

  const makeRoom = (t: number) => {
    for (const [k, list] of hits) {
      prune(list, t);
      if (!list.length) hits.delete(k);
    }
    while (hits.size >= maxKeys) {
      const oldest = hits.keys().next().value;
      if (oldest === undefined) break;
      hits.delete(oldest);
    }
  };

  return {
    hit(key) {
      const t = now();
      let list = hits.get(key);
      if (!list) {
        if (hits.size >= maxKeys) makeRoom(t);
        list = [];
        hits.set(key, list);
      }
      prune(list, t);
      if (list.length >= max) {
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((list[0] + windowMs - t) / 1000)) };
      }
      list.push(t);
      return { allowed: true };
    },
    reset() {
      hits.clear();
    },
    get size() {
      return hits.size;
    },
  };
}

const MAX_PROXY_HOPS = 10;

/**
 * Quantos proxies confiáveis ficam na frente do app (TRUST_PROXY_HOPS=<n>, 0 = usar o socket).
 * Compatibilidade: sem TRUST_PROXY_HOPS, TRUST_PROXY=true vale 1. Valor inválido => 0 (fail-safe:
 * nunca confiar em cabeçalho por engano).
 */
export function trustedProxyHops(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.TRUST_PROXY_HOPS?.trim();
  if (raw) return /^\d{1,2}$/.test(raw) && Number(raw) <= MAX_PROXY_HOPS ? Number(raw) : 0;
  return env.TRUST_PROXY === "true" ? 1 : 0;
}

/**
 * IP do cliente. Com n proxies confiáveis, usa o n-ésimo valor a partir do FIM de `x-forwarded-for`
 * (cada proxy acrescenta o endereço de quem falou com ele; os valores mais à esquerda são controlados
 * pelo cliente). Cabeçalho com menos de n valores (não passou por todos os proxies) ou n = 0 => o
 * endereço do socket.
 */
export function clientIp(c: Context): string | null {
  const hops = trustedProxyHops();
  if (hops > 0) {
    const chain = (c.req.header("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (chain.length >= hops) return chain[chain.length - hops];
  }
  try {
    return getConnInfo(c).remote.address ?? null;
  } catch {
    return null;
  }
}

function proxyProblem(raw: string | undefined, invalid: boolean, env: NodeJS.ProcessEnv): string {
  if (invalid) return `TRUST_PROXY_HOPS inválido (use 1..${MAX_PROXY_HOPS})`;
  if (raw) return "TRUST_PROXY_HOPS=0 em produção";
  if (env.TRUST_PROXY === "true") return "TRUST_PROXY=true está obsoleto: defina TRUST_PROXY_HOPS=<n> (nº de proxies confiáveis)";
  return "TRUST_PROXY_HOPS não definido em produção";
}

export class ProxyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProxyConfigError";
  }
}

/**
 * Checagem de boot do proxy reverso. Em produção, TRUST_PROXY_HOPS ausente, inválido ou 0 faz o app
 * NÃO subir (ProxyConfigError): atrás de proxy, todo cliente viraria o IP do proxy e o rate limit / teto
 * por rede passariam a valer para todos juntos (ou, com valor errado, o cliente forjaria o IP). Quem roda
 * em produção sem proxy na frente declara isso com CAPTACAO_ALLOW_NO_PROXY=true (vira só aviso).
 * Fora de produção, só avisa sobre valor inválido. Devolve o aviso emitido (ou null).
 */
export function assertProxyConfig(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.TRUST_PROXY_HOPS?.trim();
  const invalid = Boolean(raw) && trustedProxyHops(env) === 0 && raw !== "0";
  if (env.NODE_ENV === "production" && (!raw || trustedProxyHops(env) === 0)) {
    const message = `${proxyProblem(raw, invalid, env)}; Railway = 1, Railway + Cloudflare = 2`;
    if (env.CAPTACAO_ALLOW_NO_PROXY?.trim() !== "true") {
      throw new ProxyConfigError(`${message}. Sem proxy na frente, defina CAPTACAO_ALLOW_NO_PROXY=true`);
    }
    console.warn(`[rateLimit] ${message} (CAPTACAO_ALLOW_NO_PROXY=true: usando o IP do socket)`);
    return message;
  }
  if (invalid) {
    const message = `TRUST_PROXY_HOPS inválido (use 0..${MAX_PROXY_HOPS}); usando o IP do socket`;
    console.warn(`[rateLimit] ${message}`);
    return message;
  }
  return null;
}

export function tooManyRequests(c: Context, retryAfterSeconds: number) {
  c.header("Retry-After", String(retryAfterSeconds));
  return c.json({ error: "Muitas requisições; tente novamente em instantes", code: "RATE_LIMITED" }, 429);
}

/**
 * Middleware por rede do cliente (IPv4 /32, IPv6 /64: ver utils/ipNetwork.ts). O prefixo separa
 * limitadores que compartilham a mesma instância.
 */
export function rateLimitByIp(limiter: RateLimiter, prefix: string): MiddlewareHandler {
  return async (c, next) => {
    const decision = limiter.hit(`${prefix}:${networkKey(clientIp(c)) ?? "unknown"}`);
    if (decision.allowed === false) return tooManyRequests(c, decision.retryAfterSeconds);
    return next();
  };
}
