/**
 * Cache curto, em memória, da disponibilidade pública (por slug + intervalo). Só tira carga do banco na
 * vitrine: a criação do agendamento confere as vagas de novo com a agenda travada, então um valor velho
 * nunca gera overbooking (no máximo mostra uma vaga que acabou de esgotar => 409 SLOT_FULL).
 * - TTL de 15 s (o resultado também depende do relógio: antecedência mínima, horários passados).
 * - Invalidado por agenda em toda mudança de agenda (dados, regras, bloqueios, questionário) e de
 *   agendamento (criação, confirmação, cancelamento, presença, expiração, exclusão); sem id => tudo.
 * - Por processo: em várias réplicas cada uma tem o seu (o TTL limita a defasagem entre elas).
 * - Teto de entradas: ao lotar, sai a mais antiga (ordem de inserção).
 * - POR EMPRESA: o slug da agenda só é único dentro da empresa, então a chave leva o empresaId do contexto de tenant (get/set lançam
 *   sem contexto: fail-closed). `invalidateAvailability(agendaId)` usa o id da agenda (único global); sem id limpa TUDO (todas as empresas).
 */
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";

export const AVAILABILITY_TTL_MS = 15_000;
const MAX_ENTRIES = 1_000;

type Entry = { agendaId: number; expiresAt: number; value: unknown };

const entries = new Map<string, Entry>();
const systemClock = () => Date.now();
let clock: () => number = systemClock;

const keyOf = (slug: string, from: string, to: string) => `${currentEmpresaId()}|${slug}|${from}|${to}`;

export function getCachedAvailability<T>(slug: string, from: string, to: string): T | undefined {
  const key = keyOf(slug, from, to);
  const entry = entries.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= clock()) {
    entries.delete(key);
    return undefined;
  }
  return entry.value as T;
}

export function setCachedAvailability(slug: string, from: string, to: string, agendaId: number, value: unknown): void {
  const key = keyOf(slug, from, to);
  entries.delete(key);
  while (entries.size >= MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
  entries.set(key, { agendaId, expiresAt: clock() + AVAILABILITY_TTL_MS, value });
}

/** Descarta a disponibilidade em cache da agenda (ou de todas, sem id). */
export function invalidateAvailability(agendaId?: number | null): void {
  if (agendaId == null) {
    entries.clear();
    return;
  }
  for (const [key, entry] of entries) if (entry.agendaId === agendaId) entries.delete(key);
}

/** Testes: relógio injetável e tamanho atual. */
export function setAvailabilityCacheClock(now: (() => number) | null): void {
  clock = now ?? systemClock;
}

export const availabilityCacheSize = () => entries.size;
