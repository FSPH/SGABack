import { identidadeError } from "./errors.ts";

/** Slug da empresa: minúsculas, dígitos e hífen internos (3-40). Normalizado (trim + lower). */
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,38})[a-z0-9]$/;
export const DEFAULT_SLUG = "padrao";

export function normalizeSlug(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const slug = raw.trim().toLowerCase();
  return SLUG_RE.test(slug) ? slug : null;
}

export function parseSlug(raw: unknown): string {
  const slug = normalizeSlug(raw);
  if (!slug) throw identidadeError.validation("Identificador da empresa inválido (3 a 40 caracteres: letras minúsculas, números e hífen)");
  return slug;
}

/** E-mail: trim + minúsculas; formato simples (a unicidade é por empresa no banco). */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_MAX = 254;

export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  return email.length <= EMAIL_MAX && EMAIL_RE.test(email) ? email : null;
}

export function parseEmail(raw: unknown): string {
  const email = normalizeEmail(raw);
  if (!email) throw identidadeError.validation("E-mail inválido");
  return email;
}
