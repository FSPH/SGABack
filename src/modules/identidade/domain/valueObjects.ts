import { identidadeError } from "./errors.ts";

/** Slug da empresa: minúsculas, dígitos e hífen internos (3-40). Normalizado (trim + lower). */
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,38})[a-z0-9]$/;
export const DEFAULT_SLUG = "padrao";

/** Espelha o CHECK empresas_operadoras_slug_check (rotas/identificadores reservados). */
const RESERVED_SLUGS: ReadonlySet<string> = new Set(["api", "admin", "platform", "plataforma", "login", "public", "publico"]);

export function normalizeSlug(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const slug = raw.trim().toLowerCase();
  return SLUG_RE.test(slug) && !RESERVED_SLUGS.has(slug) ? slug : null;
}

export function parseSlug(raw: unknown): string {
  const slug = normalizeSlug(raw);
  if (!slug) throw identidadeError.validation("Identificador da empresa inválido (3 a 40 caracteres: letras minúsculas, números e hífen; nomes reservados não são permitidos)");
  return slug;
}

/** E-mail: trim + minúsculas; formato simples (a unicidade é GLOBAL no banco: users_email_lower_key). */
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

/** CNPJ: aceita máscara (pontos, barra, hífen, espaços); vazio/ausente => null; senão 14 dígitos com dígitos verificadores válidos. */
function cnpjCheckDigit(base: string): number {
  let weight = base.length - 7;
  let sum = 0;
  for (const ch of base) {
    sum += Number(ch) * weight;
    weight = weight === 2 ? 9 : weight - 1;
  }
  const mod = sum % 11;
  return mod < 2 ? 0 : 11 - mod;
}

export function normalizeCnpj(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const digits = raw.replace(/[\s.\-/]/g, "");
  if (!/^\d{14}$/.test(digits) || /^(\d)\1{13}$/.test(digits)) return null;
  const d1 = cnpjCheckDigit(digits.slice(0, 12));
  const d2 = cnpjCheckDigit(digits.slice(0, 12) + d1);
  return digits.endsWith(`${d1}${d2}`) ? digits : null;
}

/** undefined/null/vazio => null (sem CNPJ); inválido => 422 VALIDATION (o CHECK do banco exige ^[0-9]{14}$). */
export function parseCnpj(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "string" && raw.trim() === "") return null;
  const cnpj = normalizeCnpj(raw);
  if (!cnpj) throw identidadeError.invalid("VALIDATION", "CNPJ inválido: informe 14 dígitos");
  return cnpj;
}
