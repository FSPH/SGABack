/**
 * Cache curto, em memória, do consentimento global para os GETs PÚBLICOS (vitrine, agenda, disponibilidade).
 * O POST de agendamento e o admin nunca o usam: o POST confere o banco (e a versão sob lock) na transação,
 * então um valor velho aqui no máximo mostra o texto antigo por até o TTL (e o POST responde CONSENT_OUTDATED).
 * Por processo: com várias réplicas cada uma tem o seu, e a defasagem máxima entre elas é o TTL.
 * Invalidado no PUT global (nesta réplica). Sem dependências (testável e resetável sem tocar no banco).
 */
export const GLOBAL_CONSENT_CACHE_TTL_MS = 30_000;

let entry: { value: unknown; expiresAt: number } | null = null;
const systemClock = () => Date.now();
let clock: () => number = systemClock;

export function getCachedGlobalConsent<T>(): T | undefined {
  if (!entry) return undefined;
  if (entry.expiresAt <= clock()) {
    entry = null;
    return undefined;
  }
  return entry.value as T;
}

export function setCachedGlobalConsent(value: unknown): void {
  entry = { value, expiresAt: clock() + GLOBAL_CONSENT_CACHE_TTL_MS };
}

export function invalidateGlobalConsentCache(): void {
  entry = null;
}

/** Testes: relógio injetável. */
export function setGlobalConsentCacheClock(now: (() => number) | null): void {
  clock = now ?? systemClock;
}
