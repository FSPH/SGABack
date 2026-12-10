/**
 * Cache curto, em memória, do consentimento global para os GETs PÚBLICOS (vitrine, agenda, disponibilidade).
 * O POST de agendamento e o admin nunca o usam: o POST confere o banco (e a versão sob lock) na transação,
 * então um valor velho aqui no máximo mostra o texto antigo por até o TTL (e o POST responde CONSENT_OUTDATED).
 * Por processo: com várias réplicas cada uma tem o seu, e a defasagem máxima entre elas é o TTL.
 * POR EMPRESA: cada empresa tem o seu consentimento, então a entrada é chaveada pelo empresaId do contexto de tenant
 * (get/set lançam sem contexto: fail-closed). Invalidado no PUT global da empresa (nesta réplica).
 */
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";

export const GLOBAL_CONSENT_CACHE_TTL_MS = 30_000;

const entries = new Map<number, { value: unknown; expiresAt: number }>();
const systemClock = () => Date.now();
let clock: () => number = systemClock;

export function getCachedGlobalConsent<T>(): T | undefined {
  const empresaId = currentEmpresaId();
  const entry = entries.get(empresaId);
  if (!entry) return undefined;
  if (entry.expiresAt <= clock()) {
    entries.delete(empresaId);
    return undefined;
  }
  return entry.value as T;
}

export function setCachedGlobalConsent(value: unknown): void {
  entries.set(currentEmpresaId(), { value, expiresAt: clock() + GLOBAL_CONSENT_CACHE_TTL_MS });
}

/** Descarta o consentimento em cache da empresa (ou de todas, sem argumento: reset de testes). */
export function invalidateGlobalConsentCache(empresaId?: number): void {
  if (empresaId === undefined) entries.clear();
  else entries.delete(empresaId);
}

/** Testes: relógio injetável. */
export function setGlobalConsentCacheClock(now: (() => number) | null): void {
  clock = now ?? systemClock;
}
